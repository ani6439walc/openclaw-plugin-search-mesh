import {
  definePluginEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
import { markdownToText } from "openclaw/plugin-sdk/provider-web-fetch";
import { Type } from "typebox";
import { fetchModes, runFetch } from "./src/fetch.js";
import {
  createContextBridge,
  extractRecentTurns,
  resolveSearchMode,
  type ModeDecisionTrace,
} from "./src/mode-router.js";
import {
  createSearch,
  freshnessOptions,
  MAX_ANSWER_OUTPUT_BUDGET,
  searchModes,
  TOTAL_SEARCH_BUDGET_MS,
} from "./src/search.js";
import { settings, text, type Trace } from "./src/shared.js";

const id = "search-mesh";
const CTX_PARAM_KEY = "_smCtxId";
const SESSION_MESSAGES_LIMIT = 15;

const searchDescription =
  "Search the web with automatic mode routing, freshness, date-range, domain, country, and language filters across fallback backends.";
const fetchDescription =
  "Extract a public web page in auto, fast, or render mode. Returns login or CAPTCHA guidance when blocked.";

const providerSearchParameters = Type.Object(
  {
    query: Type.String({ minLength: 1 }),
    mode: Type.Optional(
      Type.Union(searchModes.map((mode) => Type.Literal(mode))),
    ),
    count: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
    freshness: Type.Optional(
      Type.Union(
        freshnessOptions.map((value) => Type.Literal(value)),
        { default: "any" },
      ),
    ),
    country: Type.Optional(Type.String()),
    language: Type.Optional(Type.String()),
    search_lang: Type.Optional(Type.String()),
    ui_lang: Type.Optional(Type.String()),
    domain_filter: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { maxItems: 20 }),
    ),
    date_after: Type.Optional(
      Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
    ),
    date_before: Type.Optional(
      Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
    ),
    max_tokens: Type.Optional(Type.Number()),
    max_tokens_per_page: Type.Optional(Type.Number()),
  },
  { additionalProperties: true },
);

const providerFetchParameters = Type.Object(
  {
    url: Type.String({ minLength: 1 }),
    mode: Type.Optional(
      Type.Union(
        fetchModes.map((mode) => Type.Literal(mode)),
        { default: "auto" },
      ),
    ),
    maxChars: Type.Optional(Type.Integer({ minimum: 1, default: 20_000 })),
    extractMode: Type.Optional(
      Type.Union([Type.Literal("markdown"), Type.Literal("text")]),
    ),
  },
  { additionalProperties: false },
);

function formatTrace(trace: Trace): string {
  return trace.map((step) => `${step.engine}:${step.status}`).join(",");
}

function formatModeDebug(decision: ModeDecisionTrace): string {
  const parts = [
    `mode=${decision.mode}`,
    `mode_source=${decision.source}`,
    `mode_latency_ms=${decision.latency_ms}`,
  ];
  if (decision.confidence !== undefined) {
    parts.push(`mode_confidence=${decision.confidence.toFixed(2)}`);
  }
  if (decision.fallback_reason) {
    parts.push(`mode_fallback_reason=${decision.fallback_reason}`);
  }
  return parts.join(" ");
}

function maxSanitizedContentLength(value: string): number {
  let delimiterCount = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 60 || ch === 91 || ch === 93) delimiterCount++;
  }
  return value.length + delimiterCount * 22;
}

function buildAnswerFootnote(
  mode: string,
  trace: Trace,
  ignoredParams: string[],
): string {
  const parts = [
    `engine=gemini`,
    `mode=${mode}`,
    `trace=${formatTrace(trace)}`,
  ];
  if (ignoredParams.length > 0) {
    parts.push(`ignored=${ignoredParams.join(",")}`);
  }
  return `[${parts.join(" | ")}]`;
}

function extractFilterSummary(
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const summary: Record<string, unknown> = {};
  for (const key of [
    "freshness",
    "domain_filter",
    "date_after",
    "date_before",
    "country",
    "language",
    "search_lang",
  ] as const) {
    if (args[key] !== undefined) summary[key] = args[key];
  }
  return Object.keys(summary).length > 0 ? summary : undefined;
}

function provider(key: "geminiApiKey" | "firecrawlApiKey") {
  const credentialPath = `plugins.entries.${id}.config.${key}`;
  return {
    id,
    label: "Search Mesh",
    hint: "Routes through multiple backends with optional credentials.",
    requiresCredential: false,
    envVars: [],
    placeholder: "",
    signupUrl: "https://docs.openclaw.ai/",
    credentialPath,
    inactiveSecretPaths: [credentialPath],
    getCredentialValue: () => undefined,
    setCredentialValue: () => {},
  };
}

export default definePluginEntry({
  id,
  name: "Search Mesh",
  description: "Fallback routing for web search and page extraction.",
  register(api: OpenClawPluginApi) {
    const full =
      api.registrationMode === undefined || api.registrationMode === "full";
    const discovery = api.registrationMode === "discovery";
    const toolDiscovery = api.registrationMode === "tool-discovery";
    if (!full && !discovery && !toolDiscovery) return;

    const search = createSearch();
    const contextBridge = createContextBridge();

    if (full && typeof api.on === "function") {
      api.on(
        "before_tool_call",
        async (event, ctx) => {
          if (event.params?.mode !== undefined) return;
          let recentTurns: ReturnType<typeof extractRecentTurns> = [];
          if (
            ctx.sessionKey &&
            typeof api.runtime?.subagent?.getSessionMessages === "function"
          ) {
            try {
              const history = await api.runtime.subagent.getSessionMessages({
                sessionKey: ctx.sessionKey,
                limit: SESSION_MESSAGES_LIMIT,
              });
              recentTurns = extractRecentTurns(history?.messages);
            } catch {
              // Fail-open: proceed without conversation turns.
            }
          }
          const token = contextBridge.put({
            sessionKey: ctx.sessionKey,
            agentId: ctx.agentId,
            recentTurns,
          });
          return {
            params: {
              ...event.params,
              [CTX_PARAM_KEY]: token,
            },
          };
        },
        { matcher: ["web_search"] },
      );

      api.on(
        "after_tool_call",
        (event) => {
          contextBridge.remove(event.params?.[CTX_PARAM_KEY]);
        },
        { matcher: ["web_search"] },
      );
    }

    api.registerWebSearchProvider({
      ...provider("geminiApiKey"),
      createTool: ({ config }) => ({
        description: searchDescription,
        parameters: providerSearchParameters,
        execute: async (args, context) => {
          const startedAt = Date.now();
          // Immediately strip internal bridge nonce so it never enters ignored_params or cache keys.
          const { [CTX_PARAM_KEY]: ctxToken, ...cleanArgs } = args;
          const toolCtx = contextBridge.consume(ctxToken);

          const queryText = text(cleanArgs.query);
          let modeDecision: ModeDecisionTrace | undefined;
          let effectiveArgs = cleanArgs;
          if (queryText) {
            modeDecision = await resolveSearchMode({
              explicitMode: cleanArgs.mode,
              query: queryText,
              filters: extractFilterSummary(cleanArgs),
              context: toolCtx,
              decisions: api.runtime?.decisions,
              signal: context?.signal,
            });
            if (cleanArgs.mode === undefined) {
              effectiveArgs = { ...cleanArgs, mode: modeDecision.mode };
            }
          }

          const remainingBudgetMs = Math.max(
            1,
            TOTAL_SEARCH_BUDGET_MS - (Date.now() - startedAt),
          );
          const output = await search(
            effectiveArgs,
            settings(config ?? api.config),
            context?.signal,
            { budgetMs: remainingBudgetMs, modeDecision },
          );
          const modeDebug = output.mode_decision
            ? `${formatModeDebug(output.mode_decision)} `
            : `mode=${output.mode_used} `;
          api.logger?.debug?.(
            `search-mesh web_search: ${modeDebug}engine_used=${output.engine_used ?? "none"} fallback_trace=${formatTrace(output.fallback_trace)} ignored_params=${output.ignored_params.length ? output.ignored_params.join(",") : "none"}`,
          );
          if (output.engine_used === "gemini" && output.summary) {
            const note = buildAnswerFootnote(
              output.mode_used,
              output.fallback_trace,
              output.ignored_params,
            );
            const content = `${output.summary}\n\n${note}`;
            const citationUrlChars = output.results.reduce(
              (total, row) => total + row.url.length,
              0,
            );
            if (
              citationUrlChars + maxSanitizedContentLength(content) <=
              MAX_ANSWER_OUTPUT_BUDGET
            ) {
              return {
                engine_used: output.engine_used,
                mode_used: output.mode_used,
                ...(output.mode_decision
                  ? { mode_decision: output.mode_decision }
                  : {}),
                fallback_trace: output.fallback_trace,
                ...(output.ignored_params.length
                  ? { ignored_params: output.ignored_params }
                  : {}),
                content,
                citations: output.results.map((row) => ({
                  url: row.url,
                  title: row.title,
                })),
              };
            }
          }
          return {
            ...output,
            results: output.results.map((row) => ({
              ...row,
              published: row.published_at,
            })),
          };
        },
      }),
    });
    api.registerWebFetchProvider({
      ...provider("firecrawlApiKey"),
      createTool: ({ config }) => ({
        description: fetchDescription,
        parameters: providerFetchParameters,
        execute: async (args, context) => {
          const output = await runFetch(
            args,
            settings(config ?? api.config),
            context?.signal,
            args.extractMode === "text" ? markdownToText : undefined,
          );
          if ("http_status" in output) {
            return {
              ...output,
              status: output.http_status,
              extractor: output.engine_used,
            };
          }
          const nextAction =
            "next_action" in output && output.next_action
              ? ` — ${output.next_action}`
              : "";
          throw new Error(
            `search-mesh fetch failed: ${output.status} (${output.reason})${nextAction}`,
          );
        },
      }),
    });
  },
});
