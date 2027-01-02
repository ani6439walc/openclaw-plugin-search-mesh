import {
  definePluginEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
import { markdownToText } from "openclaw/plugin-sdk/provider-web-fetch";
import { Type } from "typebox";
import {
  buildAnswerFootnote,
  enrichResultSnippetForHost,
  formatTrace,
  synthesizeAnswer,
  UTILITY_SYNTHESIS_TIMEOUT_MS,
} from "./src/answer-synthesis.js";
import { fetchModes, runFetch } from "./src/fetch.js";
import {
  createContextBridge,
  extractRecentTurns,
  fingerprintSearchArgs,
  HISTORY_READ_TIMEOUT_MS,
  resolveSearchMode,
  type ModeDecisionTrace,
} from "./src/mode-router.js";
import {
  createSearch,
  extractPublishedIsoDate,
  extractValidatedDecisionFilters,
  freshnessOptions,
  MAX_ANSWER_OUTPUT_BUDGET,
  searchModes,
  TOTAL_SEARCH_BUDGET_MS,
} from "./src/search.js";
import { abortable, deadline, settings, text } from "./src/shared.js";

const id = "search-mesh";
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

function computeDateRange(
  results: readonly { published_at?: string }[],
): { min: string; max: string } | undefined {
  let min: string | undefined;
  let max: string | undefined;
  for (const row of results) {
    if (!row.published_at) continue;
    const iso = extractPublishedIsoDate(row.published_at);
    if (!iso) continue;
    if (!min || iso < min) min = iso;
    if (!max || iso > max) max = iso;
  }
  return min && max ? { min, max } : undefined;
}

function isSearchMeshWebSearchActive(api: OpenClawPluginApi): boolean {
  const cfg = api.runtime?.config?.current?.() ?? api.config;
  const webSearch = cfg?.tools?.web?.search;
  if (webSearch?.enabled === false) return false;
  return webSearch?.provider === id;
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
          // Only collect bridge context when search-mesh is the active web_search provider.
          // Never mutate event.params so no internal bridge key leaks to host records or other providers.
          if (
            event.toolName !== "web_search" ||
            !isSearchMeshWebSearchActive(api) ||
            event.params?.mode !== undefined
          ) {
            return;
          }
          const startedAt = Date.now();
          let recentTurns: ReturnType<typeof extractRecentTurns> = [];
          if (
            ctx.sessionKey &&
            typeof api.runtime?.subagent?.getSessionMessages === "function"
          ) {
            const historySignal = deadline(
              HISTORY_READ_TIMEOUT_MS,
              ctx.abortSignal,
            );
            try {
              const history = await abortable(historySignal, () =>
                api.runtime.subagent.getSessionMessages({
                  sessionKey: ctx.sessionKey!,
                  limit: SESSION_MESSAGES_LIMIT,
                }),
              );
              recentTurns = extractRecentTurns(history?.messages);
            } catch {
              // Fail-open: proceed without conversation turns.
            }
          }
          const fingerprint = fingerprintSearchArgs(event.params ?? {});
          contextBridge.enqueue(
            fingerprint,
            {
              sessionKey: ctx.sessionKey,
              agentId: ctx.agentId,
              recentTurns,
              startedAt,
            },
            ctx.toolCallId ?? event.toolCallId,
          );
          return;
        },
        { matcher: ["web_search"] },
      );

      api.on(
        "after_tool_call",
        (event, ctx) => {
          if (event.toolName !== "web_search") return;
          contextBridge.cancel(
            ctx.toolCallId ?? event.toolCallId,
            fingerprintSearchArgs(event.params ?? {}),
          );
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
          const toolCtx =
            args.mode === undefined
              ? contextBridge.dequeue(fingerprintSearchArgs(args))
              : undefined;
          const startedAt = toolCtx?.startedAt ?? Date.now();

          const queryText = text(args.query);
          let modeDecision: ModeDecisionTrace | undefined;
          let effectiveArgs = args;
          if (queryText) {
            const decisionBudgetMs = Math.max(
              0,
              TOTAL_SEARCH_BUDGET_MS - (Date.now() - startedAt),
            );
            modeDecision = await resolveSearchMode({
              explicitMode: args.mode,
              query: queryText,
              filters: extractValidatedDecisionFilters(args),
              context: toolCtx,
              decisions: api.runtime?.decisions,
              signal: context?.signal,
              timeoutMs: Math.min(1_800, decisionBudgetMs),
            });
            if (args.mode === undefined) {
              effectiveArgs = { ...args, mode: modeDecision.mode };
            }
          }

          const remainingBudgetMs = Math.max(
            0,
            TOTAL_SEARCH_BUDGET_MS - (Date.now() - startedAt),
          );
          const output = await search(
            effectiveArgs,
            settings(config ?? api.config),
            context?.signal,
            { budgetMs: remainingBudgetMs, modeDecision },
          );
          let synth: "native" | "utility" | undefined;
          let answerText = "";
          if (output.engine_used === "gemini" && output.summary) {
            synth = "native";
            answerText = output.summary;
          } else if (
            output.engine_used &&
            output.results.length > 0 &&
            typeof api.runtime?.llm?.complete === "function"
          ) {
            const synthBudgetMs = Math.min(
              UTILITY_SYNTHESIS_TIMEOUT_MS,
              Math.max(0, TOTAL_SEARCH_BUDGET_MS - (Date.now() - startedAt)),
            );
            const synthesized = await synthesizeAnswer({
              query: queryText,
              mode: output.mode_used,
              results: output.results,
              llm: api.runtime.llm,
              agentId: toolCtx?.agentId,
              signal: context?.signal,
              timeoutMs: synthBudgetMs,
            });
            if (synthesized) {
              synth = "utility";
              answerText = synthesized;
            }
          }

          const modeDebug = output.mode_decision
            ? `${formatModeDebug(output.mode_decision)} `
            : `mode=${output.mode_used} `;
          api.logger?.debug?.(
            `search-mesh web_search: ${modeDebug}engine_used=${output.engine_used ?? "none"} synth=${synth ?? "none"} fallback_trace=${formatTrace(output.fallback_trace)} ignored_params=${output.ignored_params.length ? output.ignored_params.join(",") : "none"}`,
          );

          if (synth && answerText && output.engine_used) {
            const note = buildAnswerFootnote({
              mode: output.mode_used,
              modeDecision: output.mode_decision,
              engine: output.engine_used,
              synth,
              trace: output.fallback_trace,
              keptCount: output.results.length,
              rawCount: output.raw_count ?? output.results.length,
              dates: computeDateRange(output.results),
              tookMs: Date.now() - startedAt,
              cached: output.cached === true,
              ignoredParams: output.ignored_params,
            });
            const content = `${answerText}\n\n${note}`;
            const citationUrlChars = output.results.reduce(
              (total, row) => total + row.url.length,
              0,
            );
            const citationTitleChars = output.results.reduce(
              (total, row) => total + maxSanitizedContentLength(row.title),
              0,
            );
            if (
              citationUrlChars +
                citationTitleChars +
                maxSanitizedContentLength(content) <=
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
          const ignoredNotice = output.ignored_params.length
            ? `[ignored=${output.ignored_params.join(",")}]`
            : undefined;
          return {
            ...output,
            results: output.results.map((row, index) => ({
              ...row,
              snippet: enrichResultSnippetForHost(
                row,
                output.mode_used,
                index === 0 ? ignoredNotice : undefined,
              ),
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
