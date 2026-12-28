import { afterEach, expect, it, vi } from "vitest";
import { createSearch } from "../src/search.js";
import {
  config,
  jsonResponse,
  mockMcp,
  requestBody,
  sample,
} from "./fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const generalMarkdown =
  "## Search Results (1 results, 5ms)\n\n### 1. Example\n- **URL**: https://example.com/page\n- Found text\n\n ```yaml\nrequest_id: request-general\n```";

it.each(["general", "news"] as const)(
  "calls %s directly and scores the observed MCP response format",
  async (mode) => {
    const calls: unknown[] = [];
    const mock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("googleapis")) return jsonResponse({}, 429);
      expect(url).toBe("https://api.anysearch.com/mcp");
      expect(init?.headers).toMatchObject({
        authorization: "Bearer fake-test-key",
        "X-Anysearch-Client": "mcp/1.0.0",
      });
      return mockMcp(init, (name, args) => {
        calls.push([name, args]);
        return name === "search"
          ? { content: [{ type: "text", text: generalMarkdown }] }
          : {};
      });
    });
    vi.stubGlobal("fetch", mock);
    const result = await createSearch()({ query: "docs", mode }, config);
    expect(result.results).toEqual([sample]);
    expect(calls).toEqual([
      [
        "search",
        {
          query: "docs",
          max_results: 5,
          ...(mode === "news"
            ? { domain: "general", sub_domain: "general.realtime" }
            : {}),
        },
      ],
      ["score", { feedbacks: [{ request_id: "request-general", score: 4 }] }],
    ]);
  },
);

it("uses session headers, Markdown discovery, batch URL dedup and detached feedback", async () => {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("googleapis")) return jsonResponse({}, 500);
      const body = requestBody(init);
      if (body.method === "initialize") {
        const event = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } })}\n\n`;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(event));
            },
          }),
          {
            headers: {
              "content-type": "text/event-stream",
              "Mcp-Session-Id": "mock-session",
            },
          },
        );
      }
      expect(init?.headers).toMatchObject({
        "Mcp-Session-Id": "mock-session",
        "MCP-Protocol-Version": "2025-03-26",
      });
      return mockMcp(init, (name, args) => {
        calls.push(name);
        if (name === "get_sub_domains") {
          expect(args).toEqual({ domains: ["code"] });
          return {
            content: [
              {
                type: "text",
                text: "### code.doc\n- `library` (required)\n### code.qa\n### code.snippet",
              },
            ],
          };
        }
        if (name === "score") {
          expect(
            args.feedbacks.map(
              (item: { request_id: string }) => item.request_id,
            ),
          ).toEqual(["a", "b", "c"]);
          return new Promise<Response>(() => {});
        }
        expect(args.queries).toEqual([
          {
            domain: "code",
            sub_domain: "code.qa",
            query: "topic",
            max_results: 2,
          },
          {
            domain: "code",
            sub_domain: "code.snippet",
            query: "topic",
            max_results: 2,
          },
        ]);
        return {
          structuredContent: {
            results: [
              {
                request_id: "a",
                results: [
                  {
                    ...sample,
                    url: "https://EXAMPLE.com:443/page?utm_source=feed#top",
                  },
                ],
              },
              {
                request_id: "b",
                results: [
                  { ...sample, url: "https://example.com/page/" },
                  { ...sample, url: "https://example.com/next" },
                ],
              },
              {
                request_id: "c",
                results: [{ ...sample, url: "https://example.com/third" }],
              },
            ],
          },
        };
      });
    }),
  );
  const result = await createSearch()(
    { query: "topic", mode: "tech", count: 2 },
    config,
  );
  expect(result.results.map((value) => value.url)).toEqual([
    sample.url,
    "https://example.com/next",
  ]);
  expect(calls).toEqual(["get_sub_domains", "batch_search", "score"]);
});

it.each([
  ["academic", "academic", "academic.paper"],
  ["social", "social_media", "social_media.social_media"],
  ["images", "resource", "resource.image"],
] as const)(
  "caches discovery for %s for 24 hours",
  async (mode, domain, subdomain) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!url.includes("anysearch")) return jsonResponse({}, 429);
        return mockMcp(init, (name, args) => {
          calls.push(name);
          if (name === "get_sub_domains") {
            expect(args.domains).toEqual([domain]);
            return {
              structuredContent: {
                sub_domains: [
                  {
                    name: subdomain,
                    parameters:
                      mode === "images"
                        ? [{ name: "query", type: "string", required: true }]
                        : [],
                  },
                ],
              },
            };
          }
          expect(args).toMatchObject({ domain, sub_domain: subdomain });
          if (mode === "images")
            expect(args.sub_domain_params).toEqual({ query: args.query });
          return { structuredContent: { results: [sample] } };
        });
      }),
    );
    const search = createSearch();
    await search({ query: "first", mode }, config);
    vi.setSystemTime(86_400_000);
    await search({ query: "second", mode }, config);
    vi.setSystemTime(86_400_001);
    await search({ query: "third", mode }, config);
    expect(calls).toEqual([
      "get_sub_domains",
      "search",
      "search",
      "get_sub_domains",
      "search",
    ]);
  },
);

it("uses standard single search on failed vertical discovery and ignores scoring failure", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("googleapis")) throw new Error("offline");
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains" || name === "score")
          return { isError: true };
        expect(args).toEqual({ query: "fallback", max_results: 5 });
        return { content: [{ type: "text", text: generalMarkdown }] };
      });
    }),
  );
  expect(
    (await createSearch()({ query: "fallback", mode: "tech" }, config)).results,
  ).toEqual([sample]);
});

it("reads subdomain and parameter tables, filtering before selecting a batch", async () => {
  const markdown = [
    "## Code Domain Capabilities",
    "Sub-domain | Description | Required parameters",
    "--- | --- | ---",
    "| `code.doc` | Search pinned docs | `library` |",
    "| `code.qa` | Search questions | — |",
    "| `code.snippet` | Search code | |",
    "### code.repo",
    "| Parameter | Type | Required | Description |",
    "| --- | --- | --- | --- |",
    "| `repo` | string | Yes | Repository slug |",
  ].join("\n");
  const searchRequest = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("anysearch")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains")
          return { content: [{ type: "text", text: markdown }] };
        searchRequest(name, args);
        return { structuredContent: { results: [sample] } };
      });
    }),
  );
  expect(
    (await createSearch()({ query: "docs", mode: "tech" }, config)).results,
  ).toEqual([sample]);
  expect(searchRequest).toHaveBeenCalledExactlyOnceWith("batch_search", {
    queries: ["code.qa", "code.snippet"].map((sub_domain) => ({
      domain: "code",
      sub_domain,
      query: "docs",
      max_results: 5,
    })),
  });
});

it("rediscovers immediately after an empty result and uses generic search if required parameters are unavailable", async () => {
  const discovery = vi
    .fn()
    .mockReturnValueOnce({ structuredContent: { sub_domains: [] } })
    .mockReturnValueOnce({
      structuredContent: {
        sub_domains: [
          {
            name: "code.doc",
            parameters: [{ name: "library", required: true }],
          },
        ],
      },
    });
  const searchRequest = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("anysearch")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains") return discovery();
        searchRequest(name, args);
        return { structuredContent: { results: [sample] } };
      });
    }),
  );
  const search = createSearch();
  for (const query of ["first", "second"]) {
    expect((await search({ query, mode: "tech" }, config)).results).toEqual([
      sample,
    ]);
  }
  expect(discovery).toHaveBeenCalledTimes(2);
  expect(searchRequest.mock.calls).toEqual([
    ["search", { query: "first", max_results: 5 }],
    ["search", { query: "second", max_results: 5 }],
  ]);
});

it("uses the vendor params column and batches only routes with satisfiable parameters", async () => {
  const markdown = [
    "| sub_domain | description | params |",
    "| --- | --- | --- |",
    "| code.symbol | Look up a symbol | symbol |",
    "| code.author | Find an author | author (required), date (optional) |",
    "| code.quote | Quote | ticker |",
    "| code.date | Exact date | date: required |",
    "| code.tickers | Lookup | query (ticker symbol) |",
    "| code.url | Lookup | query: url |",
    "| code.modes | Lookup | limit: enum(1, 5) |",
    "| code.contractless | Lookup | query |",
    "| code.stock | Lookup | query: stock_code |",
    "| code.decorated | Lookup | query: string* |",
    "| code.docs | Search docs | `query`: `string`, limit (integer), language (optional) |",
    "| code.qa | Search questions | None |",
    "| code.git | Search repositories | count: number, path (string, optional) |",
  ].join("\n");
  const searchRequest = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("anysearch")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains")
          return { content: [{ type: "text", text: markdown }] };
        searchRequest(name, args);
        return { structuredContent: { results: [sample] } };
      });
    }),
  );
  expect(
    (await createSearch()({ query: "router", mode: "tech", count: 2 }, config))
      .results,
  ).toEqual([sample]);
  const base = { query: "router", domain: "code", max_results: 2 };
  expect(searchRequest).toHaveBeenCalledExactlyOnceWith("batch_search", {
    queries: [
      {
        ...base,
        sub_domain: "code.docs",
        sub_domain_params: { query: "router", limit: 2 },
      },
      { ...base, sub_domain: "code.qa" },
      { ...base, sub_domain: "code.git", sub_domain_params: { count: 2 } },
    ],
  });
});

it("rejects constraints advertised by structured discovery even when the type matches", async () => {
  const searchRequest = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("anysearch")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains")
          return {
            structuredContent: {
              sub_domains: [
                {
                  name: "code.ticker",
                  parameters: [
                    {
                      name: "query",
                      type: "string",
                      format: "ticker",
                      required: true,
                    },
                  ],
                },
                {
                  name: "code.enum",
                  parameters: [
                    {
                      name: "limit",
                      type: "integer",
                      enum: [2, 4],
                      required: true,
                    },
                  ],
                },
                {
                  name: "code.description",
                  parameters: [
                    {
                      name: "query",
                      type: "string",
                      description: "Canonical repository URL",
                      required: true,
                    },
                  ],
                },
                {
                  name: "code.docs",
                  parameters: [
                    { name: "query", type: "string", required: true },
                  ],
                },
                {
                  name: "code.qa",
                  parameters: [
                    { name: "author", type: "string", required: false },
                  ],
                },
              ],
            },
          };
        searchRequest(name, args);
        return { structuredContent: { results: [sample] } };
      });
    }),
  );
  expect(
    (await createSearch()({ query: "routing", mode: "tech" }, config)).results,
  ).toEqual([sample]);
  const base = { query: "routing", domain: "code", max_results: 5 };
  expect(searchRequest).toHaveBeenCalledExactlyOnceWith("batch_search", {
    queries: [
      {
        ...base,
        sub_domain: "code.docs",
        sub_domain_params: { query: "routing" },
      },
      { ...base, sub_domain: "code.qa" },
    ],
  });
});

it("skips routing descriptions that disclose mandatory or ambiguous input conditions", async () => {
  const markdown = [
    "| sub_domain | description | params |",
    "| --- | --- | --- |",
    "| code.ticker | Requires a ticker symbol | query: string |",
    "| code.url | Expects a canonical URL from an earlier search | none |",
    "| code.id | An ID and a region are required | none |",
    "| code.date | Limited to queries containing a publication date | query: string |",
    "| code.unknown | You must supply eligible inputs as described by the provider | — |",
    "| code.docs | Search official docs | query: string |",
    "| code.qa | Searches community questions with no additional requirements | none |",
  ].join("\n");
  const routes = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("anysearch")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains")
          return { content: [{ type: "text", text: markdown }] };
        routes(name, args);
        return { structuredContent: { results: [sample] } };
      });
    }),
  );
  expect(
    (await createSearch()({ query: "docs", mode: "tech" }, config)).results,
  ).toEqual([sample]);
  expect(routes).toHaveBeenCalledExactlyOnceWith("batch_search", {
    queries: [
      {
        query: "docs",
        max_results: 5,
        domain: "code",
        sub_domain: "code.docs",
        sub_domain_params: { query: "docs" },
      },
      { query: "docs", max_results: 5, domain: "code", sub_domain: "code.qa" },
    ],
  });
});

it.each([true, false])(
  "skips image params without a contract and uses the next available route (candidate %s)",
  async (hasCandidate) => {
    const routes = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (String(url).includes("firecrawl")) return jsonResponse({}, 429);
        if (String(url).includes("searx"))
          return jsonResponse({ results: [sample] });
        return mockMcp(init, (name, args) => {
          if (name === "get_sub_domains")
            return {
              structuredContent: {
                sub_domains: [
                  {
                    name: "resource.image",
                    parameters: [{ name: "type", required: true }],
                  },
                  ...(hasCandidate
                    ? [{ name: "resource.photos", parameters: [] }]
                    : []),
                ],
              },
            };
          routes(name, args);
          return { structuredContent: { results: [sample] } };
        });
      }),
    );
    expect(
      await createSearch()({ query: "mountains", mode: "images" }, config),
    ).toMatchObject({
      engine_used: hasCandidate ? "anysearch" : "searxng",
    });
    expect(routes.mock.calls).toEqual(
      hasCandidate
        ? [
            [
              "search",
              {
                query: "mountains",
                max_results: 5,
                domain: "resource",
                sub_domain: "resource.photos",
              },
            ],
          ]
        : [],
    );
  },
);

it("keeps independent requirements after negated route conditions", async () => {
  const markdown = [
    "| sub_domain | description | params |",
    "| --- | --- | --- |",
    "| code.comma | No account required, requires stock ticker | query: string |",
    "| code.semicolon | Does not require API key; must provide repository URL | none |",
    "| code.but | Does not require auth but requires a ticker | none |",
    "| code.and | Does not require login and needs a region | none |",
    "| code.while | No login required while the route needs a date | none |",
    "| code.however | Does not require auth however requires an ID | none |",
    "| code.open | No login required | none |",
    "| code.docs | Does not require an API key. Search docs | query: string |",
  ].join("\n");
  const routes = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("anysearch")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains")
          return { content: [{ type: "text", text: markdown }] };
        routes(name, args);
        return { structuredContent: { results: [sample] } };
      });
    }),
  );
  expect(
    (await createSearch()({ query: "docs", mode: "tech" }, config)).results,
  ).toEqual([sample]);
  const route = { query: "docs", max_results: 5, domain: "code" };
  expect(routes).toHaveBeenCalledExactlyOnceWith("batch_search", {
    queries: [
      { ...route, sub_domain: "code.open" },
      {
        ...route,
        sub_domain: "code.docs",
        sub_domain_params: { query: "docs" },
      },
    ],
  });
});

it("exempts only the independent no-extra-parameters phrase", async () => {
  const markdown = [
    "| sub_domain | description | params |",
    "| --- | --- | --- |",
    "| code.required | No additional parameters required, requires stock ticker. | none |",
    "| code.region | No other fields are needed; must provide a region. | none |",
    "| code.repo | No extra arguments needed but requires a repository URL. | none |",
    "| code.docs | No additional parameters required. | none |",
    "| code.qa | No extra input needed. | none |",
    "| code.git | No other fields are required. | none |",
  ].join("\n");
  const routes = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("anysearch")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        if (name === "get_sub_domains")
          return { content: [{ type: "text", text: markdown }] };
        routes(name, args);
        return { structuredContent: { results: [sample] } };
      });
    }),
  );
  expect(
    (await createSearch()({ query: "router", mode: "tech" }, config)).results,
  ).toEqual([sample]);
  expect(routes).toHaveBeenCalledExactlyOnceWith("batch_search", {
    queries: ["code.docs", "code.qa", "code.git"].map((sub_domain) => ({
      query: "router",
      max_results: 5,
      domain: "code",
      sub_domain,
    })),
  });
});
