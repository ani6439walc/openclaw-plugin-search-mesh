import { createAnySearch, openAnySearch } from "./anysearch.js";
import {
  abortable,
  bearer,
  choice,
  deadline,
  Failure,
  httpUrl,
  json,
  positiveInt,
  post,
  reason,
  record,
  request,
  rows,
  text,
  type Settings,
  type Trace,
} from "./shared.js";

export const searchModes = [
  "general",
  "news",
  "tech",
  "academic",
  "social",
  "images",
] as const;
export const freshnessOptions = ["day", "week", "month", "any"] as const;
type Mode = (typeof searchModes)[number];
export const providerFreshnessOptions = [...freshnessOptions, "year"] as const;
type Freshness = (typeof providerFreshnessOptions)[number];
type Search = {
  query: string;
  count: number;
  mode: Mode;
  freshness: Freshness;
};
type Result = {
  title: string;
  url: string;
  snippet: string;
  published_at?: string;
};
type SearchOutput = {
  engine_used: string | null;
  fallback_trace: Trace;
  results: Result[];
  summary?: string;
};

const guidance: Record<Exclude<Mode, "images">, string> = {
  general: "Prioritize credible sources relevant to the query.",
  news: "Prioritize the latest news reporting and include publication dates.",
  tech: "Prioritize official documentation, GitHub repositories, issues and releases, RFCs, and Stack Overflow.",
  academic: "Prioritize peer-reviewed papers, arXiv, PubMed, and DOI links.",
  social:
    "Prioritize authentic discussions from Reddit, Hacker News, and relevant forums.",
};

async function gemini(settings: Settings, search: Search, signal: AbortSignal) {
  const key = await settings.key("geminiApiKey");
  signal.throwIfAborted();
  const { query, freshness, mode, count } = search;
  const time =
    freshness === "any"
      ? "Any publication date is acceptable."
      : `Prioritize results from the past ${freshness}.`;
  const prompt = `Use Google Search to answer with a concise grounded summary and up to ${count} sources. ${guidance[mode as keyof typeof guidance]} ${time}\nSearch query: ${query}`;
  const response = await json(
    await post(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(settings.geminiModel)}:generateContent`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
      },
      signal,
      { "x-goog-api-key": key },
    ),
    key,
  );
  const candidate = record(rows(response.candidates)[0]);
  const metadata = record(candidate.groundingMetadata);
  const support = rows(metadata.groundingSupports).map(record);
  const results = rows(metadata.groundingChunks).map((chunk, index) => {
    const web = record(record(chunk).web);
    const citations = support.filter((entry) =>
      rows(entry.groundingChunkIndices).includes(index),
    );
    return {
      url: web.uri,
      title: web.title,
      snippet: citations
        .map((entry) => text(record(entry.segment).text))
        .filter(Boolean)
        .join(" "),
    };
  });
  const summary = rows(record(candidate.content).parts)
    .map(record)
    .filter((part) => part.thought !== true)
    .map((part) => text(part.text))
    .filter(Boolean)
    .join("\n")
    .slice(0, 12_000);
  return { results, summary };
}

async function firecrawl(
  settings: Settings,
  search: Search,
  signal: AbortSignal,
) {
  const key = await settings.key("firecrawlApiKey");
  signal.throwIfAborted();
  const { query, count, mode, freshness } = search;
  const categories =
    mode === "tech"
      ? ["developer"]
      : mode === "academic"
        ? ["research"]
        : undefined;
  const tbs = {
    day: "qdr:d",
    week: "qdr:w",
    month: "qdr:m",
    year: "qdr:y",
    any: undefined,
  }[freshness];
  const source = mode === "news" || mode === "images" ? mode : "web";
  const response = await json(
    await post(
      "https://api.firecrawl.dev/v2/search",
      {
        query,
        limit: count,
        sources: [source],
        categories,
        tbs,
      },
      signal,
      bearer(key),
    ),
    key,
  );
  if (response.success === false) throw new Failure("backend_error");
  const results = Array.isArray(response.data)
    ? response.data
    : rows(record(response.data)[source]);
  return { results };
}

async function searxng(
  settings: Settings,
  search: Search,
  signal: AbortSignal,
) {
  const url = httpUrl(settings.searxngUrl);
  if (!url) throw new Failure("invalid_endpoint");
  const categories = {
    general: "general",
    news: "news",
    tech: "it",
    academic: "science",
    images: "images",
    social: "general",
  };
  url.searchParams.set("format", "json");
  url.searchParams.set("q", search.query);
  url.searchParams.set("categories", categories[search.mode]);
  if (search.freshness !== "any")
    url.searchParams.set("time_range", search.freshness);
  else url.searchParams.delete("time_range");
  const response = await json(await request(url, { signal }));
  return { results: rows(response.results) };
}

function normalize(input: unknown[], count: number, mode: Mode): Result[] {
  const result: Result[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    const row = record(item);
    const url = httpUrl(
      mode === "images"
        ? (row.imageUrl ?? row.image_url ?? row.img_src ?? row.url ?? row.link)
        : (row.url ?? row.link),
    );
    if (!url || url.href.length > 4096) continue;
    url.hash = "";
    for (const name of Array.from(url.searchParams.keys())) {
      if (/^(utm_.*|fbclid|gclid)$/i.test(name)) url.searchParams.delete(name);
    }
    const canonical = new URL(url);
    canonical.searchParams.sort();
    canonical.pathname = canonical.pathname.replace(/\/+$/, "") || "/";
    if (seen.has(canonical.href)) continue;
    seen.add(canonical.href);
    const title = (text(row.title) || url.hostname).slice(0, 512);
    const snippet = text(row.snippet ?? row.description ?? row.content).slice(
      0,
      1_200,
    );
    const published = text(
      row.published_at ?? row.published ?? row.publishedDate ?? row.date,
    );
    result.push({
      title,
      url: url.href,
      snippet,
      ...(published && published.length <= 64
        ? { published_at: published }
        : {}),
    });
    if (result.length === count) break;
  }
  return result;
}

export function createSearch() {
  const anySearch = createAnySearch();
  const cache = new Map<string, { until: number; output: SearchOutput }>();
  const limits = {
    gemini: 6_000,
    anysearch: 7_000,
    firecrawl: 5_000,
    searxng: 12_000,
  };
  return async (
    args: Record<string, unknown>,
    settings: Settings,
    parent?: AbortSignal,
    freshnessValues: readonly Freshness[] = freshnessOptions,
  ): Promise<SearchOutput> => {
    parent?.throwIfAborted();
    const query = text(args.query);
    if (!query) throw new Failure("missing_query");
    const mode = choice(args.mode, searchModes, "general");
    const freshness = choice(args.freshness, freshnessValues, "any");
    const count = positiveInt(args.count, 5, 10);
    const search = { query, count, mode, freshness };
    const key = JSON.stringify(search);
    const cached = cache.get(key);
    cache.delete(key);
    if (cached && cached.until > Date.now()) {
      cache.set(key, cached);
      return structuredClone(cached.output);
    }

    const chain = deadline(30_000, parent);
    const engines = {
      gemini: (signal: AbortSignal) => gemini(settings, search, signal),
      firecrawl: (signal: AbortSignal) => firecrawl(settings, search, signal),
      searxng: (signal: AbortSignal) => searxng(settings, search, signal),
      anysearch: async (signal: AbortSignal) => {
        const secret = await settings.key("anySearchApiKey");
        const call = await openAnySearch(secret, signal);
        const searchQuery =
          freshness === "any"
            ? query
            : `${query} (published in the past ${freshness})`;
        return { results: await anySearch(call, searchQuery, mode, count) };
      },
    };
    const order =
      mode === "images"
        ? (["firecrawl", "anysearch", "searxng"] as const)
        : (["gemini", "anysearch", "firecrawl", "searxng"] as const);
    const fallback_trace: Trace = [];
    for (const engine of order) {
      if (chain.aborted) break;
      const signal = deadline(limits[engine], chain);
      try {
        const payload = await abortable(signal, () => engines[engine](signal));
        const results = normalize(payload.results, count, mode);
        if (!results.length) throw new Failure("empty_results");
        fallback_trace.push({ engine, status: "ok" });
        const summary = "summary" in payload ? text(payload.summary) : "";
        const output = {
          engine_used: engine,
          fallback_trace,
          results,
          ...(summary ? { summary } : {}),
        };
        cache.set(key, {
          until: Date.now() + 900_000,
          output: structuredClone(output),
        });
        if (cache.size > 256) cache.delete(cache.keys().next().value!);
        return output;
      } catch (error) {
        parent?.throwIfAborted();
        fallback_trace.push({ engine, status: reason(error, signal) });
      }
    }
    return { engine_used: null, fallback_trace, results: [] };
  };
}
