import {
  definePluginEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
import { markdownToText } from "openclaw/plugin-sdk/provider-web-fetch";
import { Type } from "typebox";
import { fetchModes, runFetch } from "./src/fetch.js";
import { createSearch, freshnessOptions, searchModes } from "./src/search.js";
import { settings } from "./src/shared.js";

const id = "search-mesh";
const searchDescription =
  "Search the web with freshness, date-range, and domain filters across fallback backends.";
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
    domain_filter: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { maxItems: 20 }),
    ),
    date_after: Type.Optional(
      Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
    ),
    date_before: Type.Optional(
      Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
    ),
  },
  { additionalProperties: false },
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
          throw new Error(
            `search-mesh fetch failed: ${output.status} (${output.reason})`,
          );
        },
      }),
    });
  },
});
