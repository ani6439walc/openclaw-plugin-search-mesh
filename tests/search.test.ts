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
});
