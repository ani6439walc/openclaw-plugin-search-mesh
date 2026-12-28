import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  fetchWithSsrFGuard,
  SsrFBlockedError,
} from "openclaw/plugin-sdk/ssrf-runtime";
import entry from "../index.js";
import { settings } from "../src/shared.js";

import { jsonResponse, mockMcp, requestBody, sample } from "./fixtures.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("registers credential-optional SDK providers and two independent tool schemas", () => {
  const api = {
    config: {},
    registerTool: vi.fn(),
    registerWebFetchProvider: vi.fn(),
    registerWebSearchProvider: vi.fn(),
  };
  entry.register(api as unknown as OpenClawPluginApi);
  expect(api.registerWebSearchProvider).toHaveBeenCalledWith(
    expect.objectContaining({ id: "search-mesh", requiresCredential: false }),
  );
  expect(api.registerWebFetchProvider).toHaveBeenCalledWith(
    expect.objectContaining({ id: "search-mesh", requiresCredential: false }),
  );
  expect(api.registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
    "search_mesh_search",
    "search_mesh_fetch",
  ]);
  expect(
    api.registerTool.mock.calls[0][0].parameters.properties.mode.anyOf,
  ).toHaveLength(6);
  expect(
    api.registerTool.mock.calls[1][0].parameters.properties.mode.anyOf,
  ).toHaveLength(3);
});

it("honors limited registration modes and web tool enable flags", () => {
  const api = {
    config: { tools: { web: { fetch: { enabled: false } } } },
    registrationMode: "tool-discovery",
    registerTool: vi.fn(),
    registerWebSearchProvider: vi.fn(),
    registerWebFetchProvider: vi.fn(),
  };
  entry.register(api as unknown as OpenClawPluginApi);
  expect(api.registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
    "search_mesh_search",
  ]);
  expect(api.registerWebSearchProvider).toHaveBeenCalledTimes(1);
  expect(api.registerWebFetchProvider).toHaveBeenCalledTimes(1);
});

it("resolves OpenClaw env SecretRefs before falling back to the backend env key", async () => {
  vi.stubEnv("GEMINI_API_KEY", "fake-env-fallback");
  vi.stubEnv("SEARCH_MESH_TEST_REF", "fake-ref-value");
  const cfg = settings({
    plugins: {
      entries: {
        "search-mesh": {
          config: {
            geminiApiKey: {
              source: "env",
              provider: "default",
              id: "SEARCH_MESH_TEST_REF",
            },
          },
        },
      },
    },
  });
  expect(await cfg.key("geminiApiKey")).toBe("fake-ref-value");
  vi.stubEnv("SEARCH_MESH_TEST_REF", undefined);
  expect(await cfg.key("geminiApiKey")).toBe("fake-env-fallback");
});

it("the actual SDK DNS guard rejects a private DNS answer before network calls", async () => {
  const fetchImpl = vi.fn();
  await expect(
    fetchWithSsrFGuard({
      url: "https://example.com",
      fetchImpl,
      capture: false,
      lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
    }),
  ).rejects.toBeInstanceOf(SsrFBlockedError);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("the actual SDK guard checks redirected hosts before issuing the next request", async () => {
  const fetchImpl = vi.fn(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/" },
      }),
  );
  await expect(
    fetchWithSsrFGuard({
      url: "https://example.com",
      fetchImpl,
      capture: false,
      lookupFn: async () => [{ address: "93.184.215.14", family: 4 }],
    }),
  ).rejects.toBeInstanceOf(SsrFBlockedError);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

function registerTools() {
  const api = {
    config: {
      plugins: {
        entries: {
          "search-mesh": {
            config: {
              geminiApiKey: "fake-provider-key",
              anySearchApiKey: "fake-provider-key",
              firecrawlApiKey: "fake-provider-key",
            },
          },
        },
      },
    },
    registerTool: vi.fn(),
    registerWebFetchProvider: vi.fn(),
    registerWebSearchProvider: vi.fn(),
  };
  entry.register(api as unknown as OpenClawPluginApi);
  return {
    search: api.registerWebSearchProvider.mock.calls[0][0].createTool({}),
    fetch: api.registerWebFetchProvider.mock.calls[0][0].createTool({}),
    explicitSearch: api.registerTool.mock.calls[0][0],
    explicitFetch: api.registerTool.mock.calls[1][0],
  };
}

it("propagates native year freshness through the search provider chain only", async () => {
  const { search, explicitSearch } = registerTools();
  const hints: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const target = new URL(input);
      const body = requestBody(init);
      if (target.hostname.endsWith("googleapis.com")) {
        hints.push(body.contents[0].parts[0].text);
        return jsonResponse({}, 429);
      }
      if (target.hostname === "api.anysearch.com") {
        return mockMcp(init, (_name, args) => {
          hints.push(args.query);
          return { structuredContent: { results: [] } };
        });
      }
      if (target.hostname === "api.firecrawl.dev") {
        hints.push(body.tbs);
        return jsonResponse({}, 429);
      }
      hints.push(target.searchParams.get("time_range"));
      return jsonResponse({ results: [sample] });
    }),
  );
  const args = { query: "research", freshness: "year" };
  expect(await search.execute(args)).toMatchObject({
    engine_used: "searxng",
    results: [sample],
  });
  expect(hints).toEqual([
    expect.stringContaining("past year"),
    "research (published in the past year)",
    "qdr:y",
    "year",
  ]);
  expect(
    search.parameters.properties.freshness.anyOf.map(
      (item: { const: string }) => item.const,
    ),
  ).toContain("year");
  expect(
    explicitSearch.parameters.properties.freshness.anyOf.map(
      (item: { const: string }) => item.const,
    ),
  ).toEqual(["day", "week", "month", "any"]);
  await expect(explicitSearch.execute("test", args)).rejects.toThrow(
    "invalid_mode_or_freshness",
  );
});

const publicUrl = "https://93.184.215.14/article";

it.each([
  ["Please sign in to continue.", "auth_required", "login_wall_detected"],
  ["Verify you are human.", "captcha_blocked", "captcha_detected"],
  ["", "error", "ssrf_blocked"],
])(
  "throws a reason-only native fetch error for %s and preserves explicit guidance",
  async (markdown, status, reason) => {
    const { fetch, explicitFetch } = registerTools();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ data: { markdown } })),
    );
    const args = markdown
      ? { url: publicUrl, mode: "render" }
      : { url: "http://127.0.0.1", mode: "render" };
    const explicit = await explicitFetch.execute("test", args);
    expect(explicit.details).toMatchObject({ status, reason });
    if (markdown)
      expect(explicit.details.next_action).toEqual(expect.any(String));
    await expect(fetch.execute(args)).rejects.toThrow(
      new Error(`search-mesh fetch failed: ${status} (${reason})`),
    );
  },
);

it("returns plain text from the native fetch provider when requested", async () => {
  const { fetch } = registerTools();
  const markdown = "# Heading\n\nRead this [reference](https://example.com).";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => jsonResponse({ data: { markdown } })),
  );
  const args = { url: publicUrl, mode: "render" };
  expect(await fetch.execute({ ...args, extractMode: "text" })).toMatchObject({
    status: 200,
    text: "Heading\n\nRead this reference.",
  });
  expect(
    await fetch.execute({ ...args, extractMode: "markdown" }),
  ).toMatchObject({ status: 200, text: markdown });
});

it("uses the full native text budget after converting link-heavy Markdown", async () => {
  const { fetch } = registerTools();
  const words = ["First", "Second", "Third", "Fourth"];
  const markdown = words
    .map((word) => `[${word}](https://example.com/${"a".repeat(500)})`)
    .join(" ");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => jsonResponse({ data: { markdown } })),
  );
  const args = { url: publicUrl, mode: "render", extractMode: "text" };
  const visible = words.join(" ");
  expect(await fetch.execute({ ...args, maxChars: 20 })).toMatchObject({
    text: visible.slice(0, 20),
    truncated: true,
  });
  expect(
    await fetch.execute({ ...args, maxChars: visible.length }),
  ).toMatchObject({
    text: visible,
    truncated: false,
  });
});
