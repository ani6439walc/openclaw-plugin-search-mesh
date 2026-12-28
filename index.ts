import {
  definePluginEntry,
  type OpenClawPluginApi,
} from "openclaw/plugin-sdk/plugin-entry";
import { markdownToText } from "openclaw/plugin-sdk/provider-web-fetch";
import { wrapExternalContent } from "openclaw/plugin-sdk/security-runtime";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type } from "typebox";
import { fetchModes, runFetch } from "./src/fetch.js";
import {
  createSearch,
  freshnessOptions,
  providerFreshnessOptions,
  searchModes,
} from "./src/search.js";
import { record, settings } from "./src/shared.js";

const id = "web-router";
const searchDescription =
  "Search the web with topic and freshness controls, a fallback trace, and citations.";
const fetchDescription =
  "Extract a public web page in auto, fast, or render mode. Returns login or CAPTCHA guidance when blocked.";
const searchSchema = (
  values: typeof freshnessOptions | typeof providerFreshnessOptions,
) =>
  Type.Object(
    {
      query: Type.String({ minLength: 1 }),
      mode: Type.Optional(
        Type.Union(
          searchModes.map((mode) => Type.Literal(mode)),
          { default: "general" },
        ),
      ),
      count: Type.Optional(
        Type.Integer({ minimum: 1, maximum: 10, default: 5 }),
      ),
      freshness: Type.Optional(
        Type.Union(
          values.map((value) => Type.Literal(value)),
          { default: "any" },
        ),
      ),
    },
    { additionalProperties: false },
  );
const searchParameters = searchSchema(freshnessOptions);
const providerSearchParameters = searchSchema(providerFreshnessOptions);
const fetchParameters = Type.Object(
  {
    url: Type.String({ minLength: 1 }),
    mode: Type.Optional(
      Type.Union(
        fetchModes.map((mode) => Type.Literal(mode)),
        { default: "auto" },
      ),
    ),
    maxChars: Type.Optional(Type.Integer({ minimum: 1, default: 20_000 })),
  },
  { additionalProperties: false },
);

const providerFetchParameters = Type.Object(
  {
    ...fetchParameters.properties,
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
    label: "Web Router",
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

function networkResult(
  value: Record<string, unknown>,
  source: "web_search" | "web_fetch",
) {
  const result = jsonResult(value);
  return {
    ...result,
    content: [
      {
        type: "text" as const,
        text: wrapExternalContent(JSON.stringify(value), { source }),
      },
    ],
  };
}

export default definePluginEntry({
  id,
  name: "Web Router",
  description: "Fallback routing for web search and page extraction.",
  register(api: OpenClawPluginApi) {
    const full =
      api.registrationMode === undefined || api.registrationMode === "full";
    const discovery = api.registrationMode === "discovery";
    const toolDiscovery = api.registrationMode === "tool-discovery";
    if (!full && !discovery && !toolDiscovery) return;
    const search = createSearch();
    if (full || discovery || toolDiscovery) {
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
              providerFreshnessOptions,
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
            );
            if ("http_status" in output) {
              return {
                ...output,
                status: output.http_status,
                extractor: output.engine_used,
                text:
                  args.extractMode === "text"
                    ? markdownToText(output.text)
                    : output.text,
              };
            }
            throw new Error(JSON.stringify(output));
          },
        }),
      });
    }
    if (discovery) return;
    if (api.config.tools?.web?.search?.enabled !== false)
      api.registerTool({
        name: "web_router_search",
        label: "Web Router Search",
        resultContentSource: "network",
        description: searchDescription,
        parameters: searchParameters,
        execute: async (_callId, args, signal) =>
          networkResult(
            await search(record(args), settings(api.config), signal),
            "web_search",
          ),
      });
    if (api.config.tools?.web?.fetch?.enabled !== false)
      api.registerTool({
        name: "web_router_fetch",
        label: "Web Router Fetch",
        resultContentSource: "network",
        description: fetchDescription,
        parameters: fetchParameters,
        execute: async (_callId, args, signal) =>
          networkResult(
            await runFetch(record(args), settings(api.config), signal),
            "web_fetch",
          ),
      });
  },
});
