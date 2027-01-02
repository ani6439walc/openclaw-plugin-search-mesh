import { afterEach, describe, expect, it, vi } from "vitest";
import {
  anySearchExtract,
  anySearchRest,
  openAnySearch,
  PAPER_LABELS,
  parseAnySearchFields,
} from "../src/anysearch.js";
import { jsonResponse, mockMcp, requestBody } from "./fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("AnySearch REST search", () => {
  it("calls POST /v1/search with no tag for general and social modes and optional Bearer key", async () => {
    const calls: {
      url: string;
      headers: Headers;
      body: Record<string, any>;
    }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        calls.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: requestBody(init),
        });
        return jsonResponse({
          code: 0,
          data: {
            results: [
              {
                url: "https://example.com/a",
                title: "Result A",
                snippet: "Snippet A",
                published_at: "2026-12-01",
              },
            ],
          },
        });
      }),
    );

    const general = await anySearchRest(
      {
        query: "hello",
        mode: "general",
        count: 5,
        language: "zh-TW",
        apiKey: "fake-any-key",
      },
      AbortSignal.timeout(5_000),
    );
    expect(general).toEqual([
      {
        url: "https://example.com/a",
        title: "Result A",
        snippet: "Snippet A",
        published_at: "2026-12-01",
      },
    ]);
    expect(calls[0].url).toBe("https://api.anysearch.com/v1/search");
    expect(calls[0].headers.get("authorization")).toBe("Bearer fake-any-key");
    expect(calls[0].body).toEqual({
      query: "hello",
      max_results: 5,
      language: "zh-TW",
    });

    // Anonymous request (no apiKey) in social mode
    await anySearchRest(
      { query: "opinions", mode: "social", count: 3 },
      AbortSignal.timeout(5_000),
    );
    expect(calls[1].headers.get("authorization")).toBeNull();
    expect(calls[1].body).toEqual({
      query: "opinions",
      max_results: 3,
    });
  });

  it("queries code.doc and code.qa in parallel for tech mode, merges and deduplicates by URL", async () => {
    const tags: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const body = requestBody(init);
        tags.push(body.tag);
        if (body.tag === "code.doc") {
          return jsonResponse({
            code: 0,
            data: {
              results: [
                {
                  url: "https://docs.example.com/1",
                  title: "Doc 1",
                  snippet: "From doc",
                },
                {
                  url: "https://shared.example.com/dup",
                  title: "Shared Doc",
                  snippet: "First copy",
                },
              ],
            },
          });
        }
        return jsonResponse({
          code: 0,
          data: {
            results: [
              {
                url: "https://shared.example.com/dup",
                title: "Shared QA",
                snippet: "Duplicate",
              },
              {
                url: "https://stackoverflow.com/q/123",
                title: "QA 1",
                snippet: "From qa",
              },
            ],
          },
        });
      }),
    );

    const results = await anySearchRest(
      { query: "typescript narrow", mode: "tech", count: 5 },
      AbortSignal.timeout(5_000),
    );
    expect(tags.sort()).toEqual(["code.doc", "code.qa"]);
    expect(results).toHaveLength(3);
    expect(results.map((r) => r.url)).toEqual([
      "https://docs.example.com/1",
      "https://shared.example.com/dup",
      "https://stackoverflow.com/q/123",
    ]);
  });

  it("succeeds in tech mode when one of code.doc/code.qa fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const body = requestBody(init);
        if (body.tag === "code.doc") return jsonResponse({}, 500);
        return jsonResponse({
          code: 0,
          data: {
            results: [
              {
                url: "https://stackoverflow.com/q/456",
                title: "QA fallback",
                snippet: "Works",
              },
            ],
          },
        });
      }),
    );

    const results = await anySearchRest(
      { query: "node stream", mode: "tech", count: 5 },
      AbortSignal.timeout(5_000),
    );
    expect(results).toHaveLength(1);
    expect(results[0].url).toBe("https://stackoverflow.com/q/456");
  });

  it("parses academic.paper fields (Abstract, Authors, Venue, DOI, arxiv pdf_url)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const body = requestBody(init);
        expect(body.tag).toBe("academic.paper");
        return jsonResponse({
          code: 0,
          data: {
            results: [
              {
                url: "https://arxiv.org/abs/2401.12345",
                title: "Attention Is All You Need Revisited",
                content:
                  "Authors: Alice Smith, Bob Jones Venue: NeurIPS DOI: https://doi.org/10.1234/test Publication date: 2024-01-20 Abstract: We study attention scaling.",
              },
            ],
          },
        });
      }),
    );

    const results = await anySearchRest(
      { query: "attention", mode: "academic", count: 5 },
      AbortSignal.timeout(5_000),
    );
    expect(results).toEqual([
      {
        url: "https://arxiv.org/abs/2401.12345",
        title: "Attention Is All You Need Revisited",
        snippet: "We study attention scaling.",
        published_at: "2024-01-20",
        authors: ["Alice Smith", "Bob Jones"],
        venue: "NeurIPS",
        doi: "10.1234/test",
        pdf_url: "https://arxiv.org/pdf/2401.12345",
      },
    ]);
  });

  it("parses resource.image with params { type: discover }, img_src, and Dimensions", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const body = requestBody(init);
        expect(body).toMatchObject({
          tag: "resource.image",
          params: { type: "discover" },
        });
        return jsonResponse({
          code: 0,
          data: {
            results: [
              {
                url: "https://example.com/photo-page",
                title: "Mountain Sunset",
                content:
                  "https://cdn.example.com/mountain.jpg Source: Unsplash Dimensions: 1920x1080 Author: Jane Doe",
              },
              {
                url: "https://example.com/no-image",
                title: "Broken",
                content: "not-a-url Source: Bad",
              },
            ],
          },
        });
      }),
    );

    const results = await anySearchRest(
      { query: "mountain sunset", mode: "images", count: 5 },
      AbortSignal.timeout(5_000),
    );
    expect(results).toEqual([
      {
        url: "https://example.com/photo-page",
        img_src: "https://cdn.example.com/mountain.jpg",
        title: "Mountain Sunset",
        snippet: "Unsplash | 1920 x 1080 | Jane Doe",
        resolution: "1920 x 1080",
      },
    ]);
  });

  it("throws backend_error on non-zero code and http_401 on unauthorized", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ code: 40001, message: "bad request" })),
    );
    await expect(
      anySearchRest(
        { query: "fail", mode: "general", count: 5 },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow("backend_error");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "unauthorized" }, 401)),
    );
    await expect(
      anySearchRest(
        { query: "auth", mode: "general", count: 5, apiKey: "bad-key" },
        AbortSignal.timeout(5_000),
      ),
    ).rejects.toThrow("http_401");
  });

  it("parseAnySearchFields splits known labels accurately", () => {
    const parsed = parseAnySearchFields(
      "Type: preprint Venue: arXiv Citation count: 42",
      PAPER_LABELS,
    );
    expect(parsed).toEqual({
      Type: "preprint",
      Venue: "arXiv",
      "Citation count": "42",
    });
  });

  it("preserves MCP openAnySearch and anySearchExtract for web_fetch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        expect(String(url)).toBe("https://api.anysearch.com/mcp");
        return mockMcp(init, (name, args) => {
          expect(name).toBe("extract");
          expect(args).toEqual({ url: "https://example.com/article" });
          return {
            structuredContent: {
              url: "https://example.com/article",
              title: "Extracted Title",
              content: "Extracted body text.",
            },
          };
        });
      }),
    );

    const call = await openAnySearch("fake-key", AbortSignal.timeout(5_000));
    const page = await anySearchExtract(call, "https://example.com/article");
    expect(page).toEqual({
      url: "https://example.com/article",
      title: "Extracted Title",
      text: "Extracted body text.",
    });
  });
});
