import {
  definePluginEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
import { markdownToText } from "openclaw/plugin-sdk/provider-web-fetch";
import { Type } from "typebox";
import { fetchModes, runFetch } from "./src/fetch.js";
import {
  createSearch,
  freshnessOptions,
  MAX_ANSWER_OUTPUT_BUDGET,
  searchModes,
} from "./src/search.js";
import { settings, type Trace } from "./src/shared.js";

const id = "search-mesh";
const searchDescription =
  "Search the web with freshness, date-range, domain, country, and language filters across fallback backends.";
const fetchDescription =
  "Extract a public web page in auto, fast, or render mode. Returns login or CAPTCHA guidance when blocked.";

const providerSearchParameters = Type.Object(
  {
    query: Type.String({ minLength: 1 }),
    mode: Type.Optional(
      Type.Union(
        searchModes.map((mode) => Type.Literal(mode)),
        { default: "general" },
      ),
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

function maxSanitizedContentLength(value: string): number {
  let delimiterCount = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value.charCodeAt(i);
    if (ch === 60 || ch === 91 || ch === 93) delimiterCount++;
  }
  return value.length + delimiterCount * 22;
}

function buildAnswerFootnote(trace: Trace, ignoredParams: string[]): string {
  const parts = [`engine=gemini`, `trace=${formatTrace(trace)}`];
  if (ignoredParams.length > 0) {
    parts.push(`ignored=${ignoredParams.join(",")}`);
  }
  return `[${parts.join(" | ")}]`;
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
    api.registerWebSearchProvider({
      ...provider("geminiApiKey"),
      createTool: ({ config }) => ({
        description: searchDescription,
        parameters: providerSearchParameters,
        execute: async (args, context) => {
          const output = await search(
            args,
            settings(config ?? api.config),
            context?.signal,
          );
          api.logger?.debug?.(
            `search-mesh web_search: engine_used=${output.engine_used ?? "none"} fallback_trace=${formatTrace(output.fallback_trace)} ignored_params=${output.ignored_params.length ? output.ignored_params.join(",") : "none"}`,
          );
          if (output.engine_used === "gemini" && output.summary) {
            const note = buildAnswerFootnote(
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
