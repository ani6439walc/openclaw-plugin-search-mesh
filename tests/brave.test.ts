import { afterEach, describe, expect, it, vi } from "vitest";
import {
  braveSearch,
  toBraveCountry,
  toBraveFreshness,
  toBraveLanguage,
} from "../src/brave.js";
import { jsonResponse } from "./fixtures.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Brave Web Search API", () => {
  it("sends GET with X-Subscription-Token, q, count, country, search_lang, and freshness", async () => {
    let seenUrl: URL | undefined;
    let seenToken: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        seenUrl = new URL(input);
        seenToken = new Headers(init?.headers).get("X-Subscription-Token");
        expect(init?.method).toBe("GET");
        return jsonResponse({
          web: {
            results: [
              {
                url: "https://example.com/brave-1",
                title: "Brave Result",
                description: "A snippet from Brave",
                page_age: "2026-12-20T10:00:00",
              },
            ],
          },
        });
      }),
    );

    const out = await braveSearch(
      {
        query: "openclaw site:example.com",
        count: 7,
        freshness: "week",
        country: "TW",
        language: "zh-Hant-TW",
        apiKey: "fake-brave-key",
      },
      AbortSignal.timeout(5_000),
    );

    expect(seenToken).toBe("fake-brave-key");
    expect(seenUrl?.origin + seenUrl?.pathname).toBe(
      "https://api.search.brave.com/res/v1/web/search",
    );
    expect(seenUrl?.searchParams.get("q")).toBe("openclaw site:example.com");
    expect(seenUrl?.searchParams.get("count")).toBe("7");
    expect(seenUrl?.searchParams.get("country")).toBe("TW");
    expect(seenUrl?.searchParams.get("search_lang")).toBe("zh-hant");
    expect(seenUrl?.searchParams.get("freshness")).toBe("pw");
    expect(out.results).toEqual([
      {
        url: "https://example.com/brave-1",
        title: "Brave Result",
        snippet: "A snippet from Brave",
        published_at: "2026-12-20T10:00:00",
      },
    ]);
  });

  it("maps date bounds to YYYY-MM-DDtoYYYY-MM-DD and freshness codes", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T00:00:00Z"));
    expect(toBraveFreshness("day")).toBe("pd");
    expect(toBraveFreshness("week")).toBe("pw");
    expect(toBraveFreshness("month")).toBe("pm");
    expect(toBraveFreshness("year")).toBe("py");
    expect(toBraveFreshness("any")).toBeUndefined();
    expect(toBraveFreshness("any", "2026-01-01", "2026-06-30")).toBe(
      "2026-01-01to2026-06-30",
    );
    expect(toBraveFreshness("any", "2026-10-01", undefined)).toBe(
      "2026-10-01to2026-12-27",
    );
    expect(toBraveFreshness("any", undefined, "2025-12-31")).toBe(
      "1970-01-01to2025-12-31",
    );
  });

  it("maps BCP-47 languages and countries to Brave allowlists and omits unsupported locales", async () => {
    expect(toBraveLanguage("zh-TW")).toBe("zh-hant");
    expect(toBraveLanguage("zh-Hant")).toBe("zh-hant");
    expect(toBraveLanguage("zh-CN")).toBe("zh-hans");
    expect(toBraveLanguage("zh")).toBe("zh-hans");
    expect(toBraveLanguage("pt-BR")).toBe("pt-br");
    expect(toBraveLanguage("pt-PT")).toBe("pt-pt");
    expect(toBraveLanguage("pt")).toBeUndefined();
    expect(toBraveLanguage("en-GB")).toBe("en-gb");
    expect(toBraveLanguage("en-US")).toBe("en");
    expect(toBraveLanguage("ja")).toBe("jp");
    expect(toBraveLanguage("ja-JP")).toBe("jp");
    expect(toBraveLanguage("no")).toBe("nb");
    expect(toBraveLanguage("fil")).toBeUndefined();

    expect(toBraveCountry("TW")).toBe("TW");
    expect(toBraveCountry("gb")).toBe("GB");
    expect(toBraveCountry("IS")).toBeUndefined();
    expect(toBraveCountry("ZZ")).toBeUndefined();

    let seenUrl: URL | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        seenUrl = new URL(input);
        return jsonResponse({ web: { results: [] } });
      }),
    );
    await braveSearch(
      {
        query: "locale test",
        count: 5,
        freshness: "any",
        country: "IS",
        language: "pt",
        apiKey: "fake-brave-key",
      },
      AbortSignal.timeout(5_000),
    );
    expect(seenUrl?.searchParams.get("country")).toBeNull();
    expect(seenUrl?.searchParams.get("search_lang")).toBeNull();
  });

  it("redacts API key if echoed in response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          web: {
            results: [
              {
                url: "https://example.com/1",
                title: "Echo fake-brave-secret",
                description: "Body fake-brave-secret",
              },
            ],
          },
        }),
      ),
    );
    const out = await braveSearch(
      {
        query: "test",
        count: 5,
        freshness: "any",
        apiKey: "fake-brave-secret",
      },
      AbortSignal.timeout(5_000),
    );
    expect(JSON.stringify(out)).not.toContain("fake-brave-secret");
    expect(out.results[0].title).toBe("Echo [redacted]");
  });
});
