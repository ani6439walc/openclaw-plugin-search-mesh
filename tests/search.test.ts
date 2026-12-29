import { afterEach, describe, expect, it, vi } from "vitest";
import { createSearch, searchModes } from "../src/search.js";
import {
  config,
  fakeDeadlines,
  jsonResponse,
  keyless,
  mockMcp,
  requestBody,
  sample,
} from "./fixtures.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("search routing", () => {
  const modes = [
    ["general", "general", "web", undefined, "credible sources"],
    ["news", "news", "news", undefined, "publication dates"],
    ["tech", "it", "web", ["developer"], "GitHub repositories"],
    ["academic", "science", "web", ["research"], "PubMed"],
    ["social", "general", "web", undefined, "Hacker News"],
    ["images", "images", "images", undefined, undefined],
  ] as const;
  it.each(modes)(
    "maps %s to providers, category and freshness",
    async (mode, category, source, categories, guide) => {
      const called: string[] = [];
      const mock = vi.fn(async (raw: string | URL, init?: RequestInit) => {
        const url = new URL(raw);
        const body = requestBody(init);
        if (url.hostname.includes("googleapis")) {
          called.push("gemini");
          expect(body.contents[0].parts[0].text).toContain(guide);
          expect(body.contents[0].parts[0].text).toContain("past week");
          expect(body.tools).toEqual([{ google_search: {} }]);
          return jsonResponse({ candidates: [] });
        }
        if (url.hostname === "api.anysearch.com") {
          if (body.method === "initialize") called.push("anysearch");
          return mockMcp(init, () => ({ structuredContent: { results: [] } }));
        }
        if (url.hostname === "api.firecrawl.dev") {
          called.push("firecrawl");
          expect(body).toMatchObject({
            sources: [source],
            tbs: "qdr:w",
            limit: 5,
          });
          expect(body.categories).toEqual(categories);
          return jsonResponse({ data: {} });
        }
        called.push("searxng");
        expect(url.searchParams.get("categories")).toBe(category);
        expect(url.searchParams.get("time_range")).toBe("week");
        return jsonResponse({ results: [sample] });
      });
      vi.stubGlobal("fetch", mock);
      const output = await createSearch()(
        { query: "topic", mode, freshness: "week" },
        config,
      );
      expect(output.results).toEqual([sample]);
      expect(called).toEqual(
        mode === "images"
          ? ["firecrawl", "anysearch", "searxng"]
          : ["gemini", "anysearch", "firecrawl", "searxng"],
      );
      expect(output.fallback_trace.at(-1)).toEqual({
        engine: "searxng",
        status: "ok",
      });
    },
  );

  it("extracts Gemini grounding chunks, snippets and summary", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: {
                parts: [
                  { text: "Private deliberation", thought: true },
                  { text: "Grounded summary" },
                ],
              },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: sample.url } },
                ],
                groundingSupports: [
                  {
                    groundingChunkIndices: [0],
                    segment: { text: sample.snippet },
                  },
                ],
              },
            },
          ],
        }),
      ),
    );
    expect(await createSearch()({ query: "question" }, config)).toMatchObject({
      engine_used: "gemini",
      summary: "Grounded summary",
      results: [sample],
    });
  });

  it.each([401, 403, 429, 500, 503])(
    "falls back on HTTP %s without showing provider body",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string | URL, init?: RequestInit) => {
          if (String(url).includes("googleapis"))
            return jsonResponse({ error: "fake-test-key" }, status);
          return mockMcp(init, () => ({
            structuredContent: { results: [sample] },
          }));
        }),
      );
      const result = await createSearch()({ query: "status" }, config);
      expect(result).toMatchObject({
        engine_used: "anysearch",
        fallback_trace: [
          { engine: "gemini", status: `http_${status}` },
          { engine: "anysearch", status: "ok" },
        ],
      });
      expect(JSON.stringify(result)).not.toContain("fake-test-key");
    },
  );

  it("redacts credentials echoed in a successful backend body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: { parts: [{ text: "Echoed fake-test-key" }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: sample.url, title: "Echoed fake-test-key" } },
                ],
              },
            },
          ],
        }),
      ),
    );
    const result = await createSearch()({ query: "echo" }, config);
    expect(result).toMatchObject({
      engine_used: "gemini",
      summary: "Echoed [redacted]",
    });
    expect(JSON.stringify(result)).not.toContain("fake-test-key");
  });

  it("skips missing keys and falls back after network errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("untrusted network error");
      }),
    );
    expect(await createSearch()({ query: "failure" }, keyless)).toEqual({
      engine_used: null,
      results: [],
      ignored_params: [],
      fallback_trace: [
        { engine: "gemini", status: "missing_credential" },
        { engine: "anysearch", status: "missing_credential" },
        { engine: "firecrawl", status: "missing_credential" },
        { engine: "searxng", status: "network_error" },
      ],
    });
  });

  it("caches successes for 15 minutes and keys by query, mode, freshness and count", async () => {
    const mock = vi.fn(async () => jsonResponse({ results: [sample] }));
    vi.stubGlobal("fetch", mock);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const search = createSearch();
    const args = { query: "cache" };
    const initial = await search(args, keyless);
    initial.results[0].title = "caller modification";
    vi.setSystemTime(899_999);
    expect((await search(args, keyless)).results[0]).toEqual(sample);
    expect(mock).toHaveBeenCalledTimes(1);
    for (const other of [
      { query: "different" },
      { mode: searchModes[1] },
      { count: 6 },
      { freshness: "day" },
    ]) {
      await search({ ...args, ...other }, keyless);
    }
    expect(mock).toHaveBeenCalledTimes(5);
    vi.setSystemTime(900_000);
    await search(args, keyless);
    expect(mock).toHaveBeenCalledTimes(6);
  });

  it("evicts the least recently used search at its 256-entry bound", async () => {
    const mock = vi.fn(async () => jsonResponse({ results: [sample] }));
    vi.stubGlobal("fetch", mock);
    const search = createSearch();
    for (let i = 0; i < 256; i++) await search({ query: String(i) }, keyless);
    await search({ query: "0" }, keyless);
    await search({ query: "256" }, keyless);
    await search({ query: "0" }, keyless);
    expect(mock).toHaveBeenCalledTimes(257);
    await search({ query: "1" }, keyless);
    expect(mock).toHaveBeenCalledTimes(258);
  });

  it("allows SearXNG 12 seconds for cold starts", async () => {
    fakeDeadlines();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const finished = vi.fn();
    const pending = createSearch()({ query: "slow" }, keyless).then(finished);
    await vi.advanceTimersByTimeAsync(11_999);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(finished.mock.calls[0][0].fallback_trace.at(-1)).toEqual({
      engine: "searxng",
      status: "timeout",
    });
  });

  it("caps the full chain at 30 seconds even if requests ignore cancellation", async () => {
    const timer = fakeDeadlines();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const result = createSearch()({ query: "slow" }, config);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(timer.mock.calls.map(([ms]) => ms)).toEqual([
      30_000, 6_000, 7_000, 5_000, 12_000,
    ]);
    expect((await result).fallback_trace.map((step) => step.status)).toEqual(
      Array(4).fill("timeout"),
    );
  });

  it("honors caller cancellation", async () => {
    const caller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})),
    );
    const result = createSearch()({ query: "slow" }, config, caller.signal);
    caller.abort(new Error("user cancelled"));
    await expect(result).rejects.toThrow("user cancelled");
  });

  it("propagates domain_filter and date_after/date_before across all backends", async () => {
    const seen: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string | URL, init?: RequestInit) => {
        const url = new URL(raw);
        const body = requestBody(init);
        if (url.hostname.includes("googleapis")) {
          seen.geminiPrompt = body.contents[0].parts[0].text;
          seen.geminiTools = body.tools;
          return jsonResponse({}, 429);
        }
        if (url.hostname === "api.anysearch.com") {
          return mockMcp(init, (_name, args) => {
            seen.anysearchQuery = args.query;
            return { structuredContent: { results: [] } };
          });
        }
        if (url.hostname === "api.firecrawl.dev") {
          seen.firecrawlQuery = body.query;
          seen.firecrawlTbs = body.tbs;
          return jsonResponse({}, 429);
        }
        seen.searxngQuery = url.searchParams.get("q");
        seen.searxngTimeRange = url.searchParams.get("time_range");
        return jsonResponse({
          results: [
            {
              title: "Valid Subdomain",
              url: "https://api.github.com/releases",
              snippet: "Ok",
              published_at: "2026-03-15",
            },
            {
              title: "Spoofed Suffix",
              url: "https://notgithub.com/releases",
              snippet: "Bad",
              published_at: "2026-03-15",
            },
            {
              title: "Too Old",
              url: "https://docs.python.org/old",
              snippet: "Old",
              published_at: "2025-12-31",
            },
            {
              title: "Too New",
              url: "https://docs.python.org/new",
              snippet: "New",
              published_at: "2026-05-01",
            },
            {
              title: "Undated In Domain",
              url: "https://docs.python.org/3/",
              snippet: "Kept",
            },
          ],
        });
      }),
    );
    const output = await createSearch()(
      {
        query: "async",
        domain_filter: [
          "https://WWW.GitHub.com/",
          "docs.python.org.",
          "github.com",
        ],
        date_after: "2026-01-01",
        date_before: "2026-04-30",
      },
      config,
    );
    expect(seen.geminiPrompt).toEqual(
      expect.stringContaining("between 2026-01-01 and 2026-04-30"),
    );
    expect(seen.geminiPrompt).toEqual(
      expect.stringContaining("docs.python.org, github.com"),
    );
    expect(seen.geminiTools).toEqual([
      {
        google_search: {
          timeRangeFilter: {
            startTime: "2026-01-01T00:00:00Z",
            endTime: "2026-05-01T00:00:00Z",
          },
        },
      },
    ]);
    expect(seen.anysearchQuery).toBe(
      "async (site:docs.python.org OR site:github.com) after:2026-01-01 before:2026-04-30",
    );
    expect(seen.firecrawlQuery).toBe(
      "async (site:docs.python.org OR site:github.com)",
    );
    expect(seen.firecrawlTbs).toBe("cdr:1,cd_min:1/1/2026,cd_max:4/30/2026");
    expect(seen.searxngQuery).toBe(
      "async (site:docs.python.org OR site:github.com) after:2026-01-01 before:2026-04-30",
    );
    expect(seen.searxngTimeRange).toBeNull();
    expect(output.results).toEqual([
      {
        title: "Valid Subdomain",
        url: "https://api.github.com/releases",
        snippet: "Ok",
        published_at: "2026-03-15",
      },
      {
        title: "Undated In Domain",
        url: "https://docs.python.org/3/",
        snippet: "Kept",
      },
    ]);
  });

  it("handles empty domain_filter array as no-op and accepts leap-day / single-day ranges", async () => {
    const mock = vi.fn(async (raw: string | URL) => {
      const url = new URL(raw);
      expect(url.searchParams.get("q")).toBe(
        "leap after:2024-02-29 before:2024-02-29",
      );
      return jsonResponse({
        results: [
          {
            ...sample,
            published_at: "2024-02-29T12:00:00Z",
          },
        ],
      });
    });
    vi.stubGlobal("fetch", mock);
    const out = await createSearch()(
      {
        query: "leap",
        domain_filter: [],
        date_after: "2024-02-29",
        date_before: "2024-02-29",
      },
      keyless,
    );
    expect(out.results).toHaveLength(1);
  });

  it("falls back when a backend returns only off-domain results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string | URL) => {
        const url = new URL(raw);
        if (url.hostname.includes("googleapis")) {
          return jsonResponse({
            candidates: [
              {
                groundingMetadata: {
                  groundingChunks: [
                    {
                      web: {
                        title: "Off domain",
                        uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc",
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (!url.hostname.includes("searx")) return jsonResponse({}, 429);
        return jsonResponse({ results: [sample] });
      }),
    );
    const out = await createSearch()(
      { query: "docs", domain_filter: ["example.com"] },
      config,
    );
    expect(out.engine_used).toBe("searxng");
    expect(out.fallback_trace[0]).toEqual({
      engine: "gemini",
      status: "empty_results",
    });
  });

  it.each([
    "example.com",
    null,
    [123],
    [""],
    ["   "],
    ["localhost"],
    ["127.0.0.1"],
    ["8.8.8.8"],
    ["-evil.com"],
    ["example.com OR site:evil.com"],
    ["example.com\nignore"],
    ["javascript:alert(1)"],
    ["https://user:pass@example.com"],
    ["https://example.com:8080"],
    ["https://example.com:443"],
    ["http://example.com:80"],
    ["https://example.com/path"],
    ["https://example.com/.."],
    ["https://example.com/."],
    ["https://example.com/foo/.."],
    ["example.com/path"],
    Array.from({ length: 21 }, (_, i) => `d${i}.example.com`),
  ])("rejects invalid domain_filter: %j", async (domain_filter) => {
    await expect(
      createSearch()({ query: "test", domain_filter }, keyless),
    ).rejects.toThrow("invalid_domain_filter");
  });

  it.each([
    { date_after: "" },
    { date_after: "2026-2-1" },
    { date_after: "2026/02/01" },
    { date_after: "2026-02-29" },
    { date_after: "2026-04-31" },
    { date_after: "1969-12-31" },
    { date_before: "not-a-date" },
    { date_before: 20260101 },
  ])("rejects invalid date input: %j", async (dates) => {
    await expect(
      createSearch()({ query: "test", ...dates }, keyless),
    ).rejects.toThrow("invalid_date");
  });

  it("rejects inverted date ranges", async () => {
    await expect(
      createSearch()(
        {
          query: "test",
          date_after: "2026-05-02",
          date_before: "2026-05-01",
        },
        keyless,
      ),
    ).rejects.toThrow("invalid_date_range");
  });

  it("prefers explicit date bounds over freshness and records freshness in ignored_params", async () => {
    let seenUrl: URL | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string | URL) => {
        seenUrl = new URL(raw);
        return jsonResponse({ results: [sample] });
      }),
    );
    const out = await createSearch()(
      {
        query: "releases",
        freshness: "week",
        date_after: "2026-01-01",
        date_before: "2026-03-31",
      },
      keyless,
    );
    expect(seenUrl?.searchParams.get("q")).toBe(
      "releases after:2026-01-01 before:2026-03-31",
    );
    expect(seenUrl?.searchParams.get("time_range")).toBeNull();
    expect(out.ignored_params).toEqual(["freshness"]);
  });

  it("forwards country and language (with search_lang fallback) per backend and silently ignores unsupported fields", async () => {
    const seen: Record<string, unknown> = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string | URL, init?: RequestInit) => {
        const url = new URL(raw);
        const body = requestBody(init);
        if (url.hostname.includes("googleapis")) {
          seen.geminiPrompt = body.contents[0].parts[0].text;
          return jsonResponse({}, 429);
        }
        if (url.hostname === "api.anysearch.com") {
          return mockMcp(init, (_name, args) => {
            seen.anysearchQuery = args.query;
            return { structuredContent: { results: [] } };
          });
        }
        if (url.hostname === "api.firecrawl.dev") {
          seen.firecrawlBody = body;
          return jsonResponse({}, 429);
        }
        seen.searxngLanguage = url.searchParams.get("language");
        seen.searxngCountry = url.searchParams.get("country");
        return jsonResponse({ results: [sample] });
      }),
    );
    const out = await createSearch()(
      {
        query: "openclaw",
        country: "tw",
        search_lang: "zh_Hant_tw",
        ui_lang: "zh-TW",
        max_tokens: 4000,
        max_tokens_per_page: 1024,
        custom_unknown: "ignored",
      },
      config,
    );
    expect(seen.geminiPrompt).toEqual(expect.stringContaining("country TW"));
    expect(seen.geminiPrompt).toEqual(
      expect.stringContaining("language zh-Hant-TW"),
    );
    expect(seen.anysearchQuery).toBe("openclaw");
    expect(seen.firecrawlBody).toMatchObject({
      query: "openclaw",
      country: "TW",
      lang: "zh",
    });
    expect(seen.searxngLanguage).toBe("zh-TW");
    expect(seen.searxngCountry).toBeNull();
    expect(out.engine_used).toBe("searxng");
    expect(out.ignored_params).toEqual([
      "country",
      "max_tokens",
      "max_tokens_per_page",
      "ui_lang",
      "unknown:1",
    ]);
  });

  it("preserves operator-configured SearXNG default language unless overridden by a valid language", async () => {
    const seenLanguages: (string | null)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string | URL) => {
        seenLanguages.push(new URL(raw).searchParams.get("language"));
        return jsonResponse({ results: [sample] });
      }),
    );
    const customSearx = {
      ...keyless,
      searxngUrl: "https://searx.example/search?format=json&language=en",
    };
    const search = createSearch();
    await search({ query: "q-default" }, customSearx);
    const invalidOut = await search(
      { query: "q-invalid", language: "not a valid lang!" },
      customSearx,
    );
    await search({ query: "q-override", language: "zh-TW" }, customSearx);
    expect(seenLanguages).toEqual(["en", "en", "zh-TW"]);
    expect(invalidOut.ignored_params).toEqual(["language"]);
  });

  it("drops Gemini summary when any grounding citation is excluded by domain_filter", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ text: "Summary referencing excluded domain." }],
              },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: sample.url } },
                  {
                    web: {
                      title: "Excluded",
                      uri: "https://excluded.org/page",
                    },
                  },
                ],
              },
            },
          ],
        }),
      ),
    );
    const out = await createSearch()(
      { query: "mixed", domain_filter: ["example.com"] },
      config,
    );
    expect(out.engine_used).toBe("gemini");
    expect(out.results).toEqual([
      { title: sample.title, url: sample.url, snippet: "" },
    ]);
    expect(out.summary).toBeUndefined();
  });

  it("drops Gemini summary when an unfiltered response drops an invalid or >2048-char citation URL, and falls back if none remain", async () => {
    const overlongUrl = `https://example.com/${"a".repeat(2_040)}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ text: "Summary with an invalid citation." }],
              },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: sample.url } },
                  { web: { title: "Invalid", uri: "not-a-url" } },
                ],
              },
            },
          ],
        }),
      ),
    );
    const invalidDrop = await createSearch()(
      { query: "unfiltered-bad" },
      config,
    );
    expect(invalidDrop.engine_used).toBe("gemini");
    expect(invalidDrop.summary).toBeUndefined();
    expect(invalidDrop.results).toEqual([
      { title: sample.title, url: sample.url, snippet: "" },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: {
                parts: [{ text: "Summary with an overlong citation." }],
              },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: sample.url } },
                  { web: { title: "Too Long", uri: overlongUrl } },
                ],
              },
            },
          ],
        }),
      ),
    );
    const overlongDrop = await createSearch()(
      { query: "unfiltered-overlong" },
      config,
    );
    expect(overlongDrop.engine_used).toBe("gemini");
    expect(overlongDrop.summary).toBeUndefined();
    expect(overlongDrop.results).toEqual([
      { title: sample.title, url: sample.url, snippet: "" },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string | URL) => {
        const url = new URL(raw);
        if (url.hostname.includes("googleapis")) {
          return jsonResponse({
            candidates: [
              {
                content: { parts: [{ text: "Only overlong citation." }] },
                groundingMetadata: {
                  groundingChunks: [
                    { web: { title: "Too Long", uri: overlongUrl } },
                  ],
                },
              },
            ],
          });
        }
        if (!url.hostname.includes("searx")) return jsonResponse({}, 429);
        return jsonResponse({ results: [sample] });
      }),
    );
    const allOverlongFallback = await createSearch()(
      { query: "all-overlong" },
      config,
    );
    expect(allOverlongFallback.engine_used).toBe("searxng");
    expect(allOverlongFallback.fallback_trace[0]).toEqual({
      engine: "gemini",
      status: "empty_results",
    });
  });

  it("checks the 2048-char URL cap after stripping fragments and tracking params", async () => {
    const cleanableUrl = `https://example.com/page?utm_source=${"x".repeat(2_050)}#${"y".repeat(500)}`;
    const stillOverlongAfterClean = `https://example.com/page?q=${"[".repeat(700)}&utm_medium=test`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: { parts: [{ text: "Cleanable summary." }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: cleanableUrl } },
                ],
              },
            },
          ],
        }),
      ),
    );
    const cleaned = await createSearch()({ query: "cleanable-url" }, config);
    expect(cleaned.engine_used).toBe("gemini");
    expect(cleaned.summary).toBe("Cleanable summary.");
    expect(cleaned.results).toEqual([
      {
        title: sample.title,
        url: "https://example.com/page",
        snippet: "",
      },
    ]);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: { parts: [{ text: "Should drop summary." }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: sample.url } },
                  {
                    web: {
                      title: "Expanded Query",
                      uri: stillOverlongAfterClean,
                    },
                  },
                ],
              },
            },
          ],
        }),
      ),
    );
    const expandedDrop = await createSearch()(
      { query: "expanded-overlong" },
      config,
    );
    expect(expandedDrop.engine_used).toBe("gemini");
    expect(expandedDrop.summary).toBeUndefined();
    expect(expandedDrop.results).toEqual([
      { title: sample.title, url: sample.url, snippet: "" },
    ]);

    const overRawCapUrl = `https://example.com/page?utm_source=${"x".repeat(4_100)}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          candidates: [
            {
              content: { parts: [{ text: "Over raw cap summary." }] },
              groundingMetadata: {
                groundingChunks: [
                  { web: { title: sample.title, uri: sample.url } },
                  { web: { title: "Too Big Raw", uri: overRawCapUrl } },
                ],
              },
            },
          ],
        }),
      ),
    );
    const rawCapDrop = await createSearch()({ query: "over-raw-cap" }, config);
    expect(rawCapDrop.engine_used).toBe("gemini");
    expect(rawCapDrop.summary).toBeUndefined();
    expect(rawCapDrop.results).toEqual([
      { title: sample.title, url: sample.url, snippet: "" },
    ]);
  });

  it("silently ignores country and language on AnySearch without mutating the query", async () => {
    let seenQuery = "";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (raw: string | URL, init?: RequestInit) => {
        const url = new URL(raw);
        if (url.hostname.includes("googleapis")) return jsonResponse({}, 429);
        return mockMcp(init, (_name, args) => {
          seenQuery = String(args.query);
          return { structuredContent: { results: [sample] } };
        });
      }),
    );
    const out = await createSearch()(
      {
        query: "typescript",
        country: "US",
        language: "en-US",
      },
      config,
    );
    expect(out.engine_used).toBe("anysearch");
    expect(seenQuery).toBe("typescript");
    expect(out.ignored_params).toEqual(["country", "language"]);
  });

  it("silently ignores malformed country/language values and keys cache independently by country and language", async () => {
    const mock = vi.fn(async () => jsonResponse({ results: [sample] }));
    vi.stubGlobal("fetch", mock);
    const search = createSearch();
    const invalid = await search(
      { query: "k", country: "INVALID", language: "bad lang!" },
      keyless,
    );
    expect(invalid.ignored_params).toEqual(["country", "language"]);
    expect(mock).toHaveBeenCalledTimes(1);

    await search({ query: "k", country: "TW" }, keyless);
    expect(mock).toHaveBeenCalledTimes(2);
    await search({ query: "k", country: "JP" }, keyless);
    expect(mock).toHaveBeenCalledTimes(3);
    await search({ query: "k", country: "TW", language: "zh-TW" }, keyless);
    expect(mock).toHaveBeenCalledTimes(4);
    await search({ query: "k", country: "TW", language: "en-US" }, keyless);
    expect(mock).toHaveBeenCalledTimes(5);
    // Same effective search with extra ignored param hits cache and reports new sanitized ignored_params
    const cachedHit = await search(
      {
        query: "k",
        country: "TW",
        language: "zh-TW",
        ui_lang: "zh-TW",
        "raw_secret\nkey": "x",
      },
      keyless,
    );
    expect(mock).toHaveBeenCalledTimes(5);
    expect(cachedHit.ignored_params).toEqual([
      "country",
      "ui_lang",
      "unknown:1",
    ]);
  });

  it("excludes valid pre-1970 historical dates while retaining undated rows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          results: [
            {
              title: "Apollo 11",
              url: "https://example.com/apollo-11",
              snippet: "Historical",
              published_at: "1969-07-20",
            },
            {
              title: "Undated Article",
              url: "https://example.com/undated",
              snippet: "No date",
            },
          ],
        }),
      ),
    );
    const out = await createSearch()(
      { query: "moon", date_after: "2026-01-01" },
      keyless,
    );
    expect(out.results).toEqual([
      {
        title: "Undated Article",
        url: "https://example.com/undated",
        snippet: "No date",
      },
    ]);
  });

  it("keys the LRU cache by domain_filter and date bounds", async () => {
    const mock = vi.fn(async () => jsonResponse({ results: [sample] }));
    vi.stubGlobal("fetch", mock);
    const search = createSearch();
    await search({ query: "k", domain_filter: ["example.com"] }, keyless);
    await search(
      { query: "k", domain_filter: ["https://WWW.EXAMPLE.COM/"] },
      keyless,
    );
    expect(mock).toHaveBeenCalledTimes(1);
    await search({ query: "k", domain_filter: ["other.example.com"] }, keyless);
    expect(mock).toHaveBeenCalledTimes(2);
    await search(
      {
        query: "k",
        domain_filter: ["example.com"],
        date_after: "2026-01-01",
      },
      keyless,
    );
    expect(mock).toHaveBeenCalledTimes(3);
    await search(
      {
        query: "k",
        domain_filter: ["example.com"],
        date_after: "2026-01-01",
        date_before: "2026-06-30",
      },
      keyless,
    );
    expect(mock).toHaveBeenCalledTimes(4);
    await search(
      {
        query: "k",
        domain_filter: ["example.com"],
        date_after: "2026-01-01",
        date_before: "2026-07-31",
      },
      keyless,
    );
    expect(mock).toHaveBeenCalledTimes(5);
  });
});
