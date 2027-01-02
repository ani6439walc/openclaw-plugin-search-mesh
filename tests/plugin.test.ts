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

it("registers credential-optional SDK providers without explicit tools", () => {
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
  expect(api.registerTool).not.toHaveBeenCalled();
  const searchTool = api.registerWebSearchProvider.mock.calls[0][0].createTool(
    {},
  );
  expect(searchTool.parameters.properties.domain_filter).toBeDefined();
  expect(searchTool.parameters.properties.date_after).toBeDefined();
  expect(searchTool.parameters.properties.date_before).toBeDefined();
  expect(searchTool.parameters.properties.country).toBeDefined();
  expect(searchTool.parameters.properties.language).toBeDefined();
  expect(searchTool.parameters.properties.search_lang).toBeDefined();
  expect(searchTool.parameters.additionalProperties).toBe(true);
  const fetchTool = api.registerWebFetchProvider.mock.calls[0][0].createTool(
    {},
  );
  expect(fetchTool.parameters.properties.mode.default).toBe("auto");
});

it.each(["discovery", "tool-discovery", "full"] as const)(
  "registers providers only in %s registration mode",
  (registrationMode) => {
    const api = {
      config: {},
      registrationMode,
      registerTool: vi.fn(),
      registerWebSearchProvider: vi.fn(),
      registerWebFetchProvider: vi.fn(),
    };
    entry.register(api as unknown as OpenClawPluginApi);
    expect(api.registerTool).not.toHaveBeenCalled();
    expect(api.registerWebSearchProvider).toHaveBeenCalledTimes(1);
    expect(api.registerWebFetchProvider).toHaveBeenCalledTimes(1);
  },
);

it("skips registration in unsupported registration modes", () => {
  const api = {
    config: {},
    registrationMode: "setup-only",
    registerTool: vi.fn(),
    registerWebSearchProvider: vi.fn(),
    registerWebFetchProvider: vi.fn(),
  };
  entry.register(api as unknown as OpenClawPluginApi);
  expect(api.registerTool).not.toHaveBeenCalled();
  expect(api.registerWebSearchProvider).not.toHaveBeenCalled();
  expect(api.registerWebFetchProvider).not.toHaveBeenCalled();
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

function registerProviders(options?: {
  decisions?: Record<string, unknown>;
  getSessionMessages?: ReturnType<typeof vi.fn>;
  llm?: { complete: ReturnType<typeof vi.fn> };
  searchProvider?: string | null;
}) {
  const debug = vi.fn();
  const hooks = new Map<
    string,
    { handler: (...args: any[]) => any; opts?: Record<string, unknown> }
  >();
  const searchProvider =
    options?.searchProvider === undefined
      ? "search-mesh"
      : options.searchProvider;
  const api = {
    config: {
      tools: {
        web: {
          search: {
            enabled: true,
            ...(searchProvider ? { provider: searchProvider } : {}),
          },
        },
      },
      plugins: {
        entries: {
          "search-mesh": {
            config: {
              geminiApiKey: "fake-provider-key",
              braveApiKey: "fake-provider-key",
              anySearchApiKey: "fake-provider-key",
              firecrawlApiKey: "fake-provider-key",
            },
          },
        },
      },
    },
    logger: { debug },
    runtime: {
      ...(options?.decisions ? { decisions: options.decisions } : {}),
      ...(options?.llm ? { llm: options.llm } : {}),
      ...(options?.getSessionMessages
        ? { subagent: { getSessionMessages: options.getSessionMessages } }
        : {}),
    },
    on: vi.fn((name: string, handler: (...args: any[]) => any, opts?: any) => {
      hooks.set(name, { handler, opts });
    }),
    registerTool: vi.fn(),
    registerWebFetchProvider: vi.fn(),
    registerWebSearchProvider: vi.fn(),
  };
  entry.register(api as unknown as OpenClawPluginApi);
  return {
    api,
    debug,
    hooks,
    search: api.registerWebSearchProvider.mock.calls[0][0].createTool({}),
    fetch: api.registerWebFetchProvider.mock.calls[0][0].createTool({}),
  };
}

it("propagates native year freshness through the search provider chain", async () => {
  const { search } = registerProviders();
  const hints: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const target = new URL(input);
      const body = init?.body ? requestBody(init) : {};
      if (target.hostname.endsWith("googleapis.com")) {
        hints.push(body.contents[0].parts[0].text);
        return jsonResponse({}, 429);
      }
      if (target.hostname === "api.search.brave.com") {
        hints.push(target.searchParams.get("freshness"));
        return jsonResponse({}, 429);
      }
      if (target.hostname === "api.anysearch.com") {
        hints.push(body.query);
        return jsonResponse({ code: 0, data: { results: [] } });
      }
      if (target.hostname === "api.firecrawl.dev") {
        hints.push(body.tbs);
        return jsonResponse({}, 429);
      }
      hints.push(target.searchParams.get("time_range"));
      return jsonResponse({ results: [sample] });
    }),
  );
  const args = { query: "research", mode: "general", freshness: "year" };
  expect(await search.execute(args)).toMatchObject({
    engine_used: "searxng",
    results: [sample],
  });
  expect(hints).toEqual([
    expect.stringContaining("past year"),
    "py",
    "research",
    "qdr:y",
    "year",
  ]);
  expect(
    search.parameters.properties.freshness.anyOf.map(
      (item: { const: string }) => item.const,
    ),
  ).toEqual(["day", "week", "month", "year", "any"]);
});

it("forwards domain_filter and date_after/date_before through the search provider", async () => {
  const { search } = registerProviders();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const target = new URL(input);
      if (!target.hostname.includes("searx")) return jsonResponse({}, 429);
      expect(target.searchParams.get("q")).toBe("release site:example.com");
      return jsonResponse({
        results: [
          {
            title: "In range",
            url: "https://docs.example.com/release",
            snippet: "Matched",
            published_at: "2026-06-15",
          },
          {
            title: "Wrong domain",
            url: "https://other.org/release",
            snippet: "Filtered",
            published_at: "2026-06-15",
          },
        ],
      });
    }),
  );
  const out = await search.execute({
    query: "release",
    mode: "general",
    domain_filter: ["WWW.EXAMPLE.COM"],
    date_after: "2026-01-01",
    date_before: "2026-12-31",
  });
  expect(out.results).toEqual([
    {
      title: "In range",
      url: "https://docs.example.com/release",
      snippet: "Matched",
      published_at: "2026-06-15",
      published: "2026-06-15",
    },
  ]);
});

it("returns OpenClaw answer shape ({ content, citations }) without results when Gemini yields a grounded summary", async () => {
  const { search, debug } = registerProviders();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({
        candidates: [
          {
            content: { parts: [{ text: "Gemini grounded summary." }] },
            groundingMetadata: {
              groundingChunks: [
                { web: { title: sample.title, uri: sample.url } },
              ],
            },
          },
        ],
      }),
    ),
  );
  const clean = await search.execute({ query: "answer-clean" });
  expect(clean).toMatchObject({
    engine_used: "gemini",
    mode_used: "general",
    fallback_trace: [{ engine: "gemini", status: "ok" }],
    citations: [{ url: sample.url, title: sample.title }],
  });
  expect(clean.content).toMatch(
    /^Gemini grounded summary\.\n\n\[mode=general\(fallback:no_decisions_runtime\) \| engine=gemini \| synth=native \| trace=gemini:ok \| sources=1 \| took=\d+ms\]$/,
  );
  expect("results" in clean).toBe(false);
  expect(debug).toHaveBeenCalledWith(
    expect.stringContaining(
      "engine_used=gemini synth=native fallback_trace=gemini:ok ignored_params=none",
    ),
  );

  const withIgnored = await search.execute({
    query: "answer-ignored",
    ui_lang: "zh-TW",
    max_tokens: 1000,
    freshness: "week",
    date_after: "2026-01-01",
    "secret_key\ninjected": "sensitive",
    extra_custom: 42,
  });
  expect(withIgnored).toMatchObject({
    engine_used: "gemini",
    mode_used: "general",
    fallback_trace: [{ engine: "gemini", status: "ok" }],
    ignored_params: ["freshness", "max_tokens", "ui_lang", "unknown:2"],
    citations: [{ url: sample.url, title: sample.title }],
  });
  expect(withIgnored.content).toMatch(
    /^Gemini grounded summary\.\n\n\[mode=general\(fallback:no_decisions_runtime\) \| engine=gemini \| synth=native \| trace=gemini:ok \| sources=1 \| took=\d+ms \| ignored=freshness,max_tokens,ui_lang,unknown:2\]$/,
  );
  expect("results" in withIgnored).toBe(false);
  expect(withIgnored.content).not.toContain("secret_key");
  expect(withIgnored.content).not.toContain("extra_custom");
  expect(debug).toHaveBeenCalledWith(
    expect.stringContaining(
      "engine_used=gemini synth=native fallback_trace=gemini:ok ignored_params=freshness,max_tokens,ui_lang,unknown:2",
    ),
  );
  // Cache hit with different unknown key must not leak prior or new raw key names and marks cached=true
  const cachedClean = await search.execute({
    query: "answer-ignored",
    date_after: "2026-01-01",
  });
  expect(cachedClean).toMatchObject({
    engine_used: "gemini",
    mode_used: "general",
    fallback_trace: [{ engine: "gemini", status: "ok" }],
    citations: [{ url: sample.url, title: sample.title }],
  });
  expect(cachedClean.content).toMatch(
    /^Gemini grounded summary\.\n\n\[mode=general\(fallback:no_decisions_runtime\) \| engine=gemini \| synth=native \| trace=gemini:ok \| sources=1 \| took=\d+ms \| cached=true\]$/,
  );
});

it("bridges recent 5 turns via before_tool_call opaque _smCtxId into Decision API, strips _smCtxId, and cleans up in after_tool_call", async () => {
  const getSessionMessages = vi.fn(async () => ({
    messages: [
      { role: "user", content: "I am debugging a TypeScript compiler issue" },
      { role: "assistant", content: "Let me check the TS 7 docs" },
    ],
  }));
  const evaluate = vi.fn(async (batch: any, opts: any) => {
    expect(batch.state.recentTurns).toEqual([
      { role: "user", text: "I am debugging a TypeScript compiler issue" },
      { role: "assistant", text: "Let me check the TS 7 docs" },
    ]);
    expect(opts.agentId).toBe("main");
    return {
      status: "ok",
      result: {
        model: "decision-mini",
        answers: {
          search_mode: {
            type: "choice",
            choice: "tech",
            probabilities: { tech: 0.92, general: 0.08 },
            confidence: 0.92,
          },
        },
      },
      provenance: { provider: "test", model: "decision-mini" },
    };
  });

  const { hooks, search, debug } = registerProviders({
    decisions: { evaluate },
    getSessionMessages,
  });

  expect(hooks.get("before_tool_call")?.opts).toEqual({
    matcher: ["web_search"],
  });
  expect(hooks.get("after_tool_call")?.opts).toEqual({
    matcher: ["web_search"],
  });

  const hookParams = { query: "TS7 isolatedDeclarations" };
  const hookResult = await hooks.get("before_tool_call")!.handler(
    { toolName: "web_search", params: hookParams, toolCallId: "tc-1" },
    {
      sessionKey: "agent:main:test",
      agentId: "main",
      toolName: "web_search",
      toolCallId: "tc-1",
    },
  );
  expect(getSessionMessages).toHaveBeenCalledWith({
    sessionKey: "agent:main:test",
    limit: 15,
  });
  // Hook must never mutate event.params or inject any host-visible bridge key
  expect(hookResult).toBeUndefined();
  expect(Object.keys(hookParams)).toEqual(["query"]);

  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string | URL) => {
      const url = new URL(raw);
      if (url.hostname.includes("googleapis")) {
        return jsonResponse({
          candidates: [
            {
              content: { parts: [{ text: "TS7 summary" }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: sample.url } },
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({}, 429);
    }),
  );

  const out = await search.execute(hookParams);
  expect(out.mode_used).toBe("tech");
  expect(out.mode_decision).toMatchObject({
    mode: "tech",
    source: "decision",
    confidence: 0.92,
  });
  expect(out.ignored_params).toBeUndefined();
  expect(debug).toHaveBeenCalledWith(
    expect.stringContaining("mode=tech mode_source=decision"),
  );

  // after_tool_call cleanup is safe even after dequeue
  hooks
    .get("after_tool_call")!
    .handler(
      { toolName: "web_search", params: hookParams, toolCallId: "tc-1" },
      { toolName: "web_search", toolCallId: "tc-1" },
    );
});

it("does not enqueue context or fetch history when another web_search provider is active", async () => {
  for (const searchProvider of [null, "brave"] as const) {
    const getSessionMessages = vi.fn();
    const { hooks } = registerProviders({
      searchProvider,
      getSessionMessages,
    });
    const params = { query: "native claude search" };
    const result = await hooks.get("before_tool_call")!.handler(
      { toolName: "web_search", params },
      {
        sessionKey: "agent:main:test",
        agentId: "main",
        toolName: "web_search",
      },
    );
    expect(result).toBeUndefined();
    expect(Object.keys(params)).toEqual(["query"]);
    expect(getSessionMessages).not.toHaveBeenCalled();
  }
});

it("bounds stalled getSessionMessages reads under HISTORY_READ_TIMEOUT_MS and fails open", async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () =>
        controller.abort(new DOMException("history timeout", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
  const getSessionMessages = vi.fn(() => new Promise(() => {}));
  const { hooks } = registerProviders({ getSessionMessages });
  const pending = hooks.get("before_tool_call")!.handler(
    { toolName: "web_search", params: { query: "stalled history" } },
    {
      sessionKey: "agent:main:test",
      agentId: "main",
      toolName: "web_search",
    },
  );
  await vi.advanceTimersByTimeAsync(500);
  const res = await pending;
  expect(res).toBeUndefined();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("synthesizes non-Gemini results into kind: answer via utility model and preserves metadata + ignored notices on fallback results", async () => {
  const complete = vi.fn(async (params: any) => {
    expect(params.useUtilityModel).toBe(true);
    expect(params.purpose).toBe("search-mesh.answer-synthesis");
    return {
      text: "Scaling laws show predictable loss curves [1].",
      stopReason: "stop",
    };
  });
  const { search } = registerProviders({ llm: { complete } });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (raw: string | URL) => {
      const url = new URL(raw);
      if (url.hostname === "api.firecrawl.dev") {
        return jsonResponse({
          success: true,
          data: {
            papers: [
              {
                primaryId: "arxiv:2601.00001",
                title: "Scaling Paper",
                abstract: "Loss scales as a power law.",
                authors: ["Alice"],
                ids: { doi: ["10.48550/arXiv.2601.00001"] },
                createdDate: "2026-01-15",
              },
            ],
          },
        });
      }
      return jsonResponse({}, 429);
    }),
  );

  const answer = await search.execute({
    query: "scaling laws",
    mode: "academic",
  });
  expect("results" in answer).toBe(false);
  expect(answer.engine_used).toBe("firecrawl");
  expect(answer.citations).toEqual([
    { url: "https://arxiv.org/abs/2601.00001", title: "Scaling Paper" },
  ]);
  expect(answer.content).toContain(
    "Scaling laws show predictable loss curves [1].",
  );
  expect(answer.content).toContain("DOI: 10.48550/arXiv.2601.00001");
  expect(answer.content).toContain("PDF: https://arxiv.org/pdf/2601.00001");
  expect(answer.content).toMatch(
    /\[mode=academic\(explicit\) \| engine=firecrawl \| synth=utility \| trace=firecrawl:ok \| sources=1 \| dates=2026-01-15 \| took=\d+ms\]$/,
  );

  // Degrade to kind: results if utility model throws — academic metadata & ignored notice survive in snippet
  complete.mockRejectedValueOnce(new Error("utility unavailable"));
  const degraded = await search.execute({
    query: "scaling laws 2",
    mode: "academic",
    ui_lang: "en",
  });
  expect("content" in degraded).toBe(false);
  expect(degraded.results).toHaveLength(1);
  expect(degraded.results[0].snippet).toContain(
    "DOI: 10.48550/arXiv.2601.00001",
  );
  expect(degraded.results[0].snippet).toContain(
    "PDF: https://arxiv.org/pdf/2601.00001",
  );
  expect(degraded.results[0].snippet).toContain("[ignored=ui_lang]");

  // Degrade to kind: results if synthesized content exceeds MAX_ANSWER_OUTPUT_BUDGET
  complete.mockResolvedValueOnce({
    text: `${"x".repeat(20_100)} [1]`,
    stopReason: "stop",
  });
  const overBudget = await search.execute({
    query: "scaling laws 3",
    mode: "academic",
  });
  expect("content" in overBudget).toBe(false);
  expect(overBudget.results).toHaveLength(1);
});

it("falls back to results shape when Gemini succeeds without a summary or when citations are excluded by filters", async () => {
  const { search } = registerProviders();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({
        candidates: [
          {
            content: { parts: [] },
            groundingMetadata: {
              groundingChunks: [
                { web: { title: sample.title, uri: sample.url } },
              ],
            },
          },
        ],
      }),
    ),
  );
  const noSummary = await search.execute({ query: "gemini-no-summary" });
  expect(noSummary).toMatchObject({
    engine_used: "gemini",
    results: [{ title: sample.title, url: sample.url, snippet: "" }],
  });
  expect("content" in noSummary).toBe(false);

  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: "Summary mixing allowed and excluded sources." }],
            },
            groundingMetadata: {
              groundingChunks: [
                { web: { title: sample.title, uri: sample.url } },
                {
                  web: {
                    title: "Excluded",
                    uri: "https://other.org/secret",
                  },
                },
              ],
            },
          },
        ],
      }),
    ),
  );
  const mixedFiltered = await search.execute({
    query: "gemini-mixed-filter",
    domain_filter: ["example.com"],
  });
  expect(mixedFiltered).toMatchObject({
    engine_used: "gemini",
    results: [{ title: sample.title, url: sample.url, snippet: "" }],
  });
  expect("content" in mixedFiltered).toBe(false);
  expect("summary" in mixedFiltered).toBe(false);

  // Only the trailing footnote pushing over core's shared 20,000-char budget falls back to results
  const footnoteBoundaryCitations = Array.from({ length: 10 }, (_, index) => ({
    web: {
      title: `Source ${index}`,
      uri: `https://example.com/p/${index}/${"a".repeat(1_970)}`,
    },
  }));
  // 10 * 1995 = 19,950 chars; raw summary (40 chars) fits under 20,000, but footnote pushes over
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: "Summary fits alone without the footnote." }],
            },
            groundingMetadata: { groundingChunks: footnoteBoundaryCitations },
          },
        ],
      }),
    ),
  );
  const footnoteExceeded = await search.execute({
    query: "gemini-footnote-budget-exceeded",
    count: 10,
  });
  expect(footnoteExceeded.engine_used).toBe("gemini");
  expect("content" in footnoteExceeded).toBe(false);
  expect(footnoteExceeded.results).toHaveLength(10);

  // Special-token sanitization expansion pushing over 20,000-char budget falls back to results
  const tokenExpansionCitations = Array.from({ length: 10 }, (_, index) => ({
    web: {
      title: `Source ${index}`,
      uri: `https://example.com/p/${index}/${"b".repeat(1_950)}`,
    },
  }));
  // 10 * 1975 = 19,750 chars; raw summary + footnote < 20,000, but 10x "<s>" expands by ~220 chars
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: `${"<s>".repeat(10)} short text` }],
            },
            groundingMetadata: { groundingChunks: tokenExpansionCitations },
          },
        ],
      }),
    ),
  );
  const sanitizedExceeded = await search.execute({
    query: "gemini-sanitized-budget-exceeded",
    count: 10,
  });
  expect(sanitizedExceeded.engine_used).toBe("gemini");
  expect("content" in sanitizedExceeded).toBe(false);
  expect(sanitizedExceeded.results).toHaveLength(10);
});

it("falls back to results shape when Gemini fails", async () => {
  const { search, debug } = registerProviders();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const target = new URL(input);
      if (!target.hostname.includes("searx")) return jsonResponse({}, 429);
      return jsonResponse({ results: [sample] });
    }),
  );
  const out = await search.execute({
    query: "fallback-results",
    country: "TW",
    ui_lang: "zh-TW",
  });
  expect(out).toMatchObject({
    engine_used: "searxng",
    ignored_params: ["country", "ui_lang"],
    results: [
      {
        ...sample,
        snippet: `${sample.snippet} | [ignored=country,ui_lang]`,
      },
    ],
  });
  expect("content" in out).toBe(false);
  expect(debug).toHaveBeenCalledWith(
    expect.stringContaining("engine_used=searxng"),
  );
  expect(debug).toHaveBeenCalledWith(
    expect.stringContaining("ignored_params=country,ui_lang"),
  );
});

const publicUrl = "https://93.184.215.14/article";

it("retains auto mode by default in web_fetch provider so definitive origin statuses do not fall through to remote tiers", async () => {
  const { fetch } = registerProviders();
  const seenUrls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const target = String(input);
      seenUrls.push(target);
      if (target === publicUrl) {
        return new Response(
          '<html><body><form action="/signin"><input type="password"></form></body></html>',
          { status: 403, headers: { "content-type": "text/html" } },
        );
      }
      return jsonResponse({ data: { markdown: "Should not reach remote" } });
    }),
  );
  await expect(fetch.execute({ url: publicUrl })).rejects.toThrow(
    "search-mesh fetch failed: auth_required (login_wall_detected) — Retry with the browser tool (profile=openclaw) using the user's logged-in session.",
  );
  expect(seenUrls).toEqual([publicUrl]);
});

it.each([
  [
    "Please sign in to continue.",
    "auth_required",
    "login_wall_detected",
    "Retry with the browser tool (profile=openclaw) using the user's logged-in session.",
  ],
  [
    "Verify you are human.",
    "captcha_blocked",
    "captcha_detected",
    "Stop and report the CAPTCHA block to the user; do not attempt to bypass.",
  ],
  ["", "error", "ssrf_blocked", ""],
])(
  "throws a native fetch error with next_action when present for %s",
  async (markdown, status, reason, nextAction) => {
    const { fetch } = registerProviders();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ data: { markdown } })),
    );
    const args = markdown
      ? { url: publicUrl, mode: "render" }
      : { url: "http://127.0.0.1", mode: "render" };
    const expected = nextAction
      ? `search-mesh fetch failed: ${status} (${reason}) — ${nextAction}`
      : `search-mesh fetch failed: ${status} (${reason})`;
    await expect(fetch.execute(args)).rejects.toThrow(new Error(expected));
  },
);

it("returns plain text from the native fetch provider when requested", async () => {
  const { fetch } = registerProviders();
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
  const { fetch } = registerProviders();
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
