import { isBlockedHostnameOrIp } from "openclaw/plugin-sdk/ssrf-runtime";
import { anySearchRest } from "./anysearch.js";
import { braveSearch, toBraveCountry, toBraveLanguage } from "./brave.js";
import type { ModeDecisionTrace } from "./mode-router.js";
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
  resolveOptionalKey,
  rows,
  searchModes,
  text,
  type SearchEngine,
  type SearchMode,
  type Settings,
  type Trace,
} from "./shared.js";

export { searchModes, type SearchEngine, type SearchMode };

export const freshnessOptions = [
  "day",
  "week",
  "month",
  "year",
  "any",
] as const;
type Freshness = (typeof freshnessOptions)[number];

export const MODE_CHAINS: Record<SearchMode, readonly SearchEngine[]> = {
  general: ["gemini", "brave", "anysearch", "firecrawl", "searxng"],
  news: ["gemini", "firecrawl", "brave", "searxng"],
  tech: ["gemini", "anysearch", "brave", "firecrawl", "searxng"],
  academic: ["firecrawl", "anysearch", "gemini", "searxng"],
  social: ["gemini", "brave", "anysearch", "firecrawl", "searxng"],
  images: ["anysearch", "searxng", "firecrawl"],
};

export const ENGINE_TIMEOUT_MS: Record<SearchEngine, number> = {
  gemini: 6_000,
  brave: 4_000,
  anysearch: 6_000,
  firecrawl: 5_000,
  searxng: 10_000,
};

export const TOTAL_SEARCH_BUDGET_MS = 30_000;

type Search = {
  query: string;
  count: number;
  mode: SearchMode;
  freshness: Freshness;
  domainFilter?: string[];
  dateAfter?: string;
  dateBefore?: string;
  country?: string;
  language?: string;
};

type Result = {
  title: string;
  url: string;
  snippet: string;
  published_at?: string;
  authors?: string[];
  doi?: string;
  pdf_url?: string;
  venue?: string;
  img_src?: string;
  resolution?: string;
};

export type SearchOutput = {
  engine_used: string | null;
  mode_used: SearchMode;
  mode_decision?: ModeDecisionTrace;
  fallback_trace: Trace;
  ignored_params: string[];
  results: Result[];
  raw_count?: number;
  cached?: boolean;
  summary?: string;
};

const MAX_DOMAIN_FILTERS = 20;
const MAX_RAW_URL_LENGTH = 4_096;
const MAX_URL_LENGTH = 2_048;
export const MAX_ANSWER_OUTPUT_BUDGET = 20_000;
const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4_PATTERN = /^\d+(?:\.\d+){3}$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const COUNTRY_PATTERN = /^[a-z]{2}$/i;
const LANGUAGE_PATTERN =
  /^([a-z]{2,3})(?:[-_]([a-z]{4}))?(?:[-_]([a-z]{2}|\d{3}))?$/i;
const KNOWN_SEARCH_ARGS = new Set([
  "query",
  "mode",
  "count",
  "freshness",
  "domain_filter",
  "date_after",
  "date_before",
  "country",
  "language",
  "search_lang",
]);
const KNOWN_IGNORED_SEARCH_ARGS = new Set([
  "ui_lang",
  "max_tokens",
  "max_tokens_per_page",
]);

const FIRECRAWL_PAPER_URLS: Record<string, string> = {
  arxiv: "https://arxiv.org/abs/",
  doi: "https://doi.org/",
  pmcid: "https://pmc.ncbi.nlm.nih.gov/articles/",
  pmid: "https://pubmed.ncbi.nlm.nih.gov/",
};

const FRESHNESS_DAYS: Record<Exclude<Freshness, "any">, number> = {
  day: 1,
  week: 7,
  month: 30,
  year: 365,
};

function normalizeCountry(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw || !COUNTRY_PATTERN.test(raw)) return undefined;
  return raw.toUpperCase();
}

function normalizeLanguage(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  const match = LANGUAGE_PATTERN.exec(raw);
  if (!match) return undefined;
  const lang = match[1].toLowerCase();
  const script = match[2]
    ? match[2][0].toUpperCase() + match[2].slice(1).toLowerCase()
    : undefined;
  const region = match[3] ? match[3].toUpperCase() : undefined;
  return [lang, script, region].filter(Boolean).join("-");
}

function toLocaleTag(language?: string, country?: string): string | undefined {
  if (!language) return undefined;
  const parts = language.split("-");
  const primary = parts[0].toLowerCase();
  const region = parts.find(
    (part, index) => index > 0 && /^[A-Z]{2}$/.test(part),
  );
  if (region) return `${primary}-${region}`;
  if (country) return `${primary}-${country}`;
  return primary;
}

function languageHasRegion(language?: string): boolean {
  if (!language) return false;
  return language
    .split("-")
    .some((part, index) => index > 0 && /^[A-Z]{2}$/.test(part));
}

function toFirecrawlLanguage(language: string): string | undefined {
  const primary = language.split("-")[0]?.toLowerCase() ?? "";
  return /^[a-z]{2}$/.test(primary) ? primary : undefined;
}

function dateAfterToTimeRange(
  dateAfter?: string,
): Exclude<Freshness, "any"> | undefined {
  if (!dateAfter) return undefined;
  const [year, month, day] = dateAfter.split("-").map(Number);
  const targetMs = Date.UTC(year, month - 1, day);
  const nowMs = Date.now();
  const diffDays = Math.max(0, (nowMs - targetMs) / 86_400_000);
  if (diffDays <= 1.5) return "day";
  if (diffDays <= 7.5) return "week";
  if (diffDays <= 31.5) return "month";
  if (diffDays <= 366.5) return "year";
  return undefined;
}

function freshnessToFromIsoDate(freshness: Exclude<Freshness, "any">): string {
  const now = new Date();
  const from = new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() - FRESHNESS_DAYS[freshness],
    ),
  );
  return from.toISOString().slice(0, 10);
}

const ORIGIN_PATTERN = /^https?:\/\/([^/?#:@]+)\/*$/i;

function normalizeDomainEntry(raw: unknown): string {
  if (typeof raw !== "string") throw new Failure("invalid_domain_filter");
  const trimmed = raw.trim();
  if (!trimmed || /[\s"'`\\<>|;,]/.test(trimmed)) {
    throw new Failure("invalid_domain_filter");
  }
  let host: string;
  if (trimmed.includes("://")) {
    const originMatch = ORIGIN_PATTERN.exec(trimmed);
    if (!originMatch) {
      throw new Failure("invalid_domain_filter");
    }
    const parsed = URL.parse(trimmed);
    if (
      !parsed ||
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.port ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Failure("invalid_domain_filter");
    }
    host = parsed.hostname;
  } else {
    if (/[/?#:@]/.test(trimmed.replace(/\/+$/, ""))) {
      throw new Failure("invalid_domain_filter");
    }
    host = trimmed.replace(/\/+$/, "");
  }
  host = host.toLowerCase().replace(/\.+$/, "");
  if (host.startsWith("www.") && host.slice(4).includes(".")) {
    host = host.slice(4);
  }
  if (
    !host ||
    host.length > 253 ||
    !DOMAIN_PATTERN.test(host) ||
    IPV4_PATTERN.test(host) ||
    isBlockedHostnameOrIp(host)
  ) {
    throw new Failure("invalid_domain_filter");
  }
  return host;
}

function parseDomainFilter(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Failure("invalid_domain_filter");
  if (value.length === 0) return undefined;
  if (value.length > MAX_DOMAIN_FILTERS) {
    throw new Failure("invalid_domain_filter");
  }
  const normalized = Array.from(
    new Set(value.map(normalizeDomainEntry)),
  ).sort();
  return normalized.length ? normalized : undefined;
}

function parseCalendarIsoDate(raw: string): string | undefined {
  const match = ISO_DATE_PATTERN.exec(raw);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return undefined;
  }
  return raw;
}

function parseIsoDate(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Failure("invalid_date");
  const trimmed = value.trim();
  const valid = parseCalendarIsoDate(trimmed);
  if (!valid) throw new Failure("invalid_date");
  const year = Number(valid.slice(0, 4));
  if (year < 1970 || year > 9999) throw new Failure("invalid_date");
  return valid;
}

function isoDateExclusiveEnd(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return next.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function toFirecrawlDate(isoDate: string): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  return `${month}/${day}/${year}`;
}

function buildSiteClause(domains?: string[]): string {
  if (!domains?.length) return "";
  if (domains.length === 1) return `site:${domains[0]}`;
  return `(${domains.map((d) => `site:${d}`).join(" OR ")})`;
}

function withSiteClause(query: string, domains?: string[]): string {
  const site = buildSiteClause(domains);
  return site ? `${query} ${site}` : query;
}

function hostMatchesDomainFilter(hostname: string, domains: string[]): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  return domains.some(
    (domain) => normalized === domain || normalized.endsWith(`.${domain}`),
  );
}

export function extractPublishedIsoDate(published: string): string | undefined {
  const trimmed = published.trim();
  if (!trimmed) return undefined;
  const isoPrefix = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/.exec(trimmed);
  if (isoPrefix) {
    return parseCalendarIsoDate(isoPrefix[1]);
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return undefined;
  return new Date(timestamp).toISOString().slice(0, 10);
}

const guidance: Record<Exclude<SearchMode, "images">, string> = {
  general: "Prioritize credible sources relevant to the query.",
  news: "Prioritize the latest news reporting and include publication dates.",
  tech: "Prioritize official documentation, GitHub repositories, issues and releases, RFCs, and Stack Overflow.",
  academic: "Prioritize peer-reviewed papers, arXiv, PubMed, and DOI links.",
  social:
    "Prioritize authentic discussions from Reddit, Hacker News, and relevant forums.",
};

async function gemini(
  key: string,
  settings: Settings,
  search: Search,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const {
    query,
    freshness,
    mode,
    count,
    domainFilter,
    dateAfter,
    dateBefore,
    country,
    language,
  } = search;
  const time =
    dateAfter && dateBefore
      ? `Only include results published between ${dateAfter} and ${dateBefore}.`
      : dateAfter
        ? `Only include results published on or after ${dateAfter}.`
        : dateBefore
          ? `Only include results published on or before ${dateBefore}.`
          : freshness === "any"
            ? "Any publication date is acceptable."
            : `Prioritize results from the past ${freshness}.`;
  const domainHint = domainFilter?.length
    ? ` Restrict results to these domains: ${domainFilter.join(", ")}.`
    : "";
  const countryHint = country
    ? ` Prefer sources and results relevant to country ${country}.`
    : "";
  const languageHint = language
    ? ` Prefer sources and answer in language ${language}.`
    : "";
  const modeGuidance = mode === "images" ? guidance.general : guidance[mode];
  const prompt = `Use Google Search to answer with a concise grounded summary and up to ${count} sources. ${modeGuidance} ${time}${domainHint}${countryHint}${languageHint}\nSearch query: ${query}`;
  const googleSearchTool: Record<string, unknown> = {};
  if (dateAfter || dateBefore) {
    const startTime = dateAfter
      ? `${dateAfter}T00:00:00Z`
      : "1970-01-01T00:00:00Z";
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    const endTime = dateBefore
      ? isoDateExclusiveEnd(dateBefore)
      : nowIso > startTime
        ? nowIso
        : isoDateExclusiveEnd(dateAfter!);
    googleSearchTool.timeRangeFilter = { startTime, endTime };
  }
  const response = await json(
    await post(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(settings.geminiModel)}:generateContent`,
      {
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: googleSearchTool }],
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

function parseFirecrawlPaper(raw: unknown) {
  const row = record(raw);
  const primaryId = text(row.primaryId);
  const colonIdx = primaryId.indexOf(":");
  if (colonIdx === -1) return undefined;
  const namespace = primaryId.slice(0, colonIdx);
  const paperId = primaryId.slice(colonIdx + 1).trim();
  const baseUrl = FIRECRAWL_PAPER_URLS[namespace];
  if (!baseUrl || !paperId) return undefined;

  const ids = record(row.ids);
  const doi =
    text(rows(ids.doi)[0]) || (namespace === "doi" ? paperId : undefined);
  const authors = rows(row.authors).map(text).filter(Boolean);
  const pdfUrl =
    namespace === "arxiv" ? `https://arxiv.org/pdf/${paperId}` : undefined;
  const publishedAt = text(row.createdDate) || undefined;

  return {
    url: `${baseUrl}${paperId}`,
    title: text(row.title) || primaryId,
    snippet: text(row.abstract),
    ...(publishedAt ? { published_at: publishedAt } : {}),
    ...(authors.length ? { authors } : {}),
    ...(doi ? { doi } : {}),
    ...(pdfUrl ? { pdf_url: pdfUrl } : {}),
  };
}

function parseFirecrawlImage(raw: unknown) {
  const row = record(raw);
  const url = text(row.url);
  if (!url) return undefined;
  const imgSrc = text(row.imageUrl);
  const width = row.imageWidth;
  const height = row.imageHeight;
  const resolution =
    typeof width === "number" &&
    typeof height === "number" &&
    width > 0 &&
    height > 0
      ? `${width} x ${height}`
      : undefined;
  return {
    url,
    title: text(row.title) || "",
    snippet: resolution ? `Dimensions: ${resolution}` : "",
    ...(imgSrc ? { img_src: imgSrc } : {}),
    ...(resolution ? { resolution } : {}),
  };
}

async function firecrawl(key: string, search: Search, signal: AbortSignal) {
  signal.throwIfAborted();
  const {
    query,
    count,
    mode,
    freshness,
    domainFilter,
    dateAfter,
    dateBefore,
    country,
    language,
  } = search;

  const source =
    mode === "news"
      ? "news"
      : mode === "images"
        ? "images"
        : mode === "academic"
          ? "papers"
          : "web";

  const body: Record<string, unknown> = {
    query: withSiteClause(query, domainFilter),
    limit: count,
    sources: [source],
  };

  if (source === "papers") {
    const fromDate =
      dateAfter ??
      (freshness !== "any" ? freshnessToFromIsoDate(freshness) : undefined);
    const toDate = dateBefore;
    if (fromDate || toDate) {
      body.date = {
        ...(fromDate ? { from: fromDate } : {}),
        ...(toDate ? { to: toDate } : {}),
      };
    }
  } else if (source === "web" || source === "news") {
    let tbs: string | undefined;
    if (dateAfter || dateBefore) {
      const parts = ["cdr:1"];
      if (dateAfter) parts.push(`cd_min:${toFirecrawlDate(dateAfter)}`);
      if (dateBefore) parts.push(`cd_max:${toFirecrawlDate(dateBefore)}`);
      tbs = parts.join(",");
    } else {
      tbs = {
        day: "qdr:d",
        week: "qdr:w",
        month: "qdr:m",
        year: "qdr:y",
        any: undefined,
      }[freshness];
    }
    if (tbs) body.tbs = tbs;
  }
  // Never send scrapeOptions or tbs on images.
  if (country) body.country = country;
  const lang = language ? toFirecrawlLanguage(language) : undefined;
  if (lang) body.lang = lang;

  const response = await json(
    await post(
      "https://api.firecrawl.dev/v2/search",
      body,
      signal,
      bearer(key),
    ),
    key,
  );
  if (response.success === false) throw new Failure("backend_error");
  const rawItems = Array.isArray(response.data)
    ? response.data
    : rows(record(response.data)[source]);

  if (source === "papers") {
    const results = rawItems
      .map(parseFirecrawlPaper)
      .filter((item): item is NonNullable<typeof item> => item !== undefined);
    return { results };
  }
  if (source === "images") {
    const results = rawItems
      .map(parseFirecrawlImage)
      .filter((item): item is NonNullable<typeof item> => item !== undefined);
    return { results };
  }
  return { results: rawItems };
}

async function searxng(
  settings: Settings,
  search: Search,
  signal: AbortSignal,
) {
  const url = httpUrl(settings.searxngUrl);
  if (!url) throw new Failure("invalid_endpoint");
  const categories: Record<SearchMode, string> = {
    general: "general",
    news: "news",
    tech: "it",
    academic: "science",
    images: "images",
    social: "general",
  };
  url.searchParams.set("format", "json");
  // Never inject after:/before: operators into SearXNG q; post-filter enforces exact date bounds.
  url.searchParams.set("q", withSiteClause(search.query, search.domainFilter));
  url.searchParams.set("categories", categories[search.mode]);

  const timeRange =
    search.dateAfter || search.dateBefore
      ? dateAfterToTimeRange(search.dateAfter)
      : search.freshness !== "any"
        ? search.freshness
        : undefined;
  if (timeRange) url.searchParams.set("time_range", timeRange);
  else url.searchParams.delete("time_range");

  const locale = toLocaleTag(search.language, search.country);
  if (locale) url.searchParams.set("language", locale);

  const response = await json(await request(url, { signal }));
  return { results: rows(response.results) };
}

function normalize(
  input: unknown[],
  search: Search,
): { results: Result[]; droppedAny: boolean } {
  const { count, mode, domainFilter, dateAfter, dateBefore } = search;
  const result: Result[] = [];
  const seen = new Set<string>();
  let droppedAny = false;
  for (const item of input) {
    const row = record(item);
    const url = httpUrl(
      mode === "images"
        ? (row.imageUrl ?? row.image_url ?? row.img_src ?? row.url ?? row.link)
        : (row.url ?? row.link),
    );
    if (!url || url.href.length > MAX_RAW_URL_LENGTH) {
      droppedAny = true;
      continue;
    }
    url.hash = "";
    for (const name of Array.from(url.searchParams.keys())) {
      if (/^(utm_.*|fbclid|gclid)$/i.test(name)) url.searchParams.delete(name);
    }
    if (url.href.length > MAX_URL_LENGTH) {
      droppedAny = true;
      continue;
    }
    if (
      domainFilter?.length &&
      !hostMatchesDomainFilter(url.hostname, domainFilter)
    ) {
      droppedAny = true;
      continue;
    }
    const published = text(
      row.published_at ?? row.published ?? row.publishedDate ?? row.date,
    );
    if ((dateAfter || dateBefore) && published) {
      const publishedDate = extractPublishedIsoDate(published);
      if (publishedDate) {
        if (dateAfter && publishedDate < dateAfter) {
          droppedAny = true;
          continue;
        }
        if (dateBefore && publishedDate > dateBefore) {
          droppedAny = true;
          continue;
        }
      }
    }
    const canonical = new URL(url);
    canonical.searchParams.sort();
    canonical.pathname = canonical.pathname.replace(/\/+$/, "") || "/";
    if (seen.has(canonical.href)) continue;
    seen.add(canonical.href);
    if (result.length === count) continue;
    const title = (text(row.title) || url.hostname).slice(0, 512);
    const snippet = text(row.snippet ?? row.description ?? row.content).slice(
      0,
      1_200,
    );
    const authors = Array.isArray(row.authors)
      ? row.authors.map(text).filter(Boolean)
      : [];
    const doi = text(row.doi);
    const pdfUrl = text(row.pdf_url);
    const venue = text(row.venue);
    const imgSrc = text(row.img_src ?? row.imageUrl ?? row.image_url);
    const resolution = text(row.resolution);
    result.push({
      title,
      url: url.href,
      snippet,
      ...(published && published.length <= 64
        ? { published_at: published }
        : {}),
      ...(authors.length ? { authors } : {}),
      ...(doi ? { doi } : {}),
      ...(pdfUrl ? { pdf_url: pdfUrl } : {}),
      ...(venue ? { venue } : {}),
      ...(mode === "images" && imgSrc ? { img_src: imgSrc } : {}),
      ...(mode === "images" && resolution ? { resolution } : {}),
    });
  }
  return { results: result, droppedAny };
}

function engineIgnoredParams(
  engine: string | null,
  search: Search,
  languageSourceKey: "language" | "search_lang",
): string[] {
  const ignored: string[] = [];
  if (engine === "anysearch") {
    if (
      search.country &&
      (!search.language || languageHasRegion(search.language))
    ) {
      ignored.push("country");
    }
    // AnySearch REST has no native time-range / freshness parameter.
    if (search.freshness !== "any") ignored.push("freshness");
    if (search.dateAfter) ignored.push("date_after");
    if (search.dateBefore) ignored.push("date_before");
  } else if (engine === "searxng") {
    if (
      search.country &&
      (!search.language || languageHasRegion(search.language))
    ) {
      ignored.push("country");
    }
  } else if (engine === "firecrawl") {
    if (search.language && !toFirecrawlLanguage(search.language)) {
      ignored.push(languageSourceKey);
    }
    if (search.mode === "images") {
      if (search.freshness !== "any") ignored.push("freshness");
      if (search.dateAfter) ignored.push("date_after");
      if (search.dateBefore) ignored.push("date_before");
    }
  } else if (engine === "brave") {
    if (search.country && !toBraveCountry(search.country)) {
      ignored.push("country");
    }
    if (search.language && !toBraveLanguage(search.language)) {
      ignored.push(languageSourceKey);
    }
  }
  return ignored;
}

export function extractValidatedDecisionFilters(
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const filters: Record<string, unknown> = {};
  if (
    typeof args.freshness === "string" &&
    (freshnessOptions as readonly string[]).includes(args.freshness) &&
    args.freshness !== "any"
  ) {
    filters.freshness = args.freshness;
  }
  if (typeof args.date_after === "string") {
    const valid = parseCalendarIsoDate(args.date_after.trim());
    if (valid && Number(valid.slice(0, 4)) >= 1970) filters.date_after = valid;
  }
  if (typeof args.date_before === "string") {
    const valid = parseCalendarIsoDate(args.date_before.trim());
    if (valid && Number(valid.slice(0, 4)) >= 1970) filters.date_before = valid;
  }
  const country = normalizeCountry(args.country);
  if (country) filters.country = country;
  const language =
    normalizeLanguage(args.language) ?? normalizeLanguage(args.search_lang);
  if (language) filters.language = language;
  if (Array.isArray(args.domain_filter) && args.domain_filter.length > 0) {
    try {
      const domains = parseDomainFilter(args.domain_filter);
      if (domains?.length) filters.domain_filter = domains.slice(0, 5);
    } catch {
      // Omit invalid domains from classifier state; full validation runs in search().
    }
  }
  return Object.keys(filters).length > 0 ? filters : undefined;
}

function mergeIgnored(base: string[], extra: string[]): string[] {
  return Array.from(new Set([...base, ...extra])).sort();
}

export type SearchRunOptions = {
  budgetMs?: number;
  modeDecision?: ModeDecisionTrace;
};

export function createSearch() {
  const cache = new Map<string, { until: number; output: SearchOutput }>();

  return async (
    args: Record<string, unknown>,
    settings: Settings,
    parent?: AbortSignal,
    options?: SearchRunOptions,
  ): Promise<SearchOutput> => {
    parent?.throwIfAborted();
    const query = text(args.query);
    if (!query) throw new Failure("missing_query");
    const mode = choice(args.mode, searchModes, "general");
    const rawFreshness = choice(args.freshness, freshnessOptions, "any");
    const count = positiveInt(args.count, 5, 10);
    const domainFilter = parseDomainFilter(args.domain_filter);
    const dateAfter = parseIsoDate(args.date_after);
    const dateBefore = parseIsoDate(args.date_before);
    if (dateAfter && dateBefore && dateAfter > dateBefore) {
      throw new Failure("invalid_date_range");
    }

    const baseIgnored: string[] = [];
    let unknownCount = 0;
    for (const [key, value] of Object.entries(args)) {
      if (value === undefined || KNOWN_SEARCH_ARGS.has(key)) continue;
      if (KNOWN_IGNORED_SEARCH_ARGS.has(key)) {
        baseIgnored.push(key);
      } else {
        unknownCount++;
      }
    }
    if (unknownCount > 0) {
      baseIgnored.push(`unknown:${unknownCount}`);
    }

    let freshness: Freshness = rawFreshness;
    if (rawFreshness !== "any" && (dateAfter || dateBefore)) {
      freshness = "any";
      baseIgnored.push("freshness");
    }

    let country: string | undefined;
    if (args.country !== undefined) {
      country = normalizeCountry(args.country);
      if (!country) baseIgnored.push("country");
    }

    let language: string | undefined;
    let languageSourceKey: "language" | "search_lang" = "language";
    if (args.language !== undefined) {
      const parsedLanguage = normalizeLanguage(args.language);
      if (parsedLanguage) {
        language = parsedLanguage;
        languageSourceKey = "language";
        if (args.search_lang !== undefined) baseIgnored.push("search_lang");
      } else {
        baseIgnored.push("language");
        if (args.search_lang !== undefined) {
          const fallbackLanguage = normalizeLanguage(args.search_lang);
          if (fallbackLanguage) {
            language = fallbackLanguage;
            languageSourceKey = "search_lang";
          } else {
            baseIgnored.push("search_lang");
          }
        }
      }
    } else if (args.search_lang !== undefined) {
      const parsedSearchLang = normalizeLanguage(args.search_lang);
      if (parsedSearchLang) {
        language = parsedSearchLang;
        languageSourceKey = "search_lang";
      } else {
        baseIgnored.push("search_lang");
      }
    }

    const search: Search = {
      query,
      count,
      mode,
      freshness,
      ...(domainFilter ? { domainFilter } : {}),
      ...(dateAfter ? { dateAfter } : {}),
      ...(dateBefore ? { dateBefore } : {}),
      ...(country ? { country } : {}),
      ...(language ? { language } : {}),
    };
    const cacheKey = JSON.stringify(search);
    const cached = cache.get(cacheKey);
    cache.delete(cacheKey);
    if (cached && cached.until > Date.now()) {
      cache.set(cacheKey, cached);
      const cloned = structuredClone(cached.output);
      cloned.ignored_params = mergeIgnored(
        baseIgnored,
        engineIgnoredParams(cloned.engine_used, search, languageSourceKey),
      );
      cloned.cached = true;
      if (options?.modeDecision) {
        cloned.mode_decision = options.modeDecision;
      }
      return cloned;
    }

    const totalBudgetMs = Math.max(
      0,
      Math.min(
        TOTAL_SEARCH_BUDGET_MS,
        options?.budgetMs ?? TOTAL_SEARCH_BUDGET_MS,
      ),
    );
    const deadlineAt = Date.now() + totalBudgetMs;
    const chain = deadline(Math.max(1, totalBudgetMs), parent);

    const order = settings.chains?.[mode]?.length
      ? settings.chains[mode]!
      : MODE_CHAINS[mode];

    const fallback_trace: Trace = [];
    for (const engine of order) {
      parent?.throwIfAborted();
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0 || chain.aborted) break;
      const engineTimeout = Math.min(ENGINE_TIMEOUT_MS[engine], remainingMs);
      const signal = deadline(engineTimeout, chain);

      try {
        const payload = await abortable(signal, async () => {
          if (engine === "gemini") {
            const apiKey = await resolveOptionalKey(settings, "geminiApiKey");
            if (!apiKey) throw new Failure("skipped:no_key");
            return gemini(apiKey, settings, search, signal);
          }
          if (engine === "brave") {
            const apiKey = await resolveOptionalKey(settings, "braveApiKey");
            if (!apiKey) throw new Failure("skipped:no_key");
            return braveSearch(
              {
                query: withSiteClause(query, domainFilter),
                count,
                freshness,
                dateAfter,
                dateBefore,
                country,
                language,
                apiKey,
              },
              signal,
            );
          }
          if (engine === "anysearch") {
            const apiKey = await resolveOptionalKey(
              settings,
              "anySearchApiKey",
            );
            const results = await anySearchRest(
              {
                query: withSiteClause(query, domainFilter),
                mode,
                count,
                language: toLocaleTag(language, country),
                apiKey,
              },
              signal,
            );
            return { results };
          }
          if (engine === "firecrawl") {
            const apiKey = await resolveOptionalKey(
              settings,
              "firecrawlApiKey",
            );
            if (!apiKey) throw new Failure("skipped:no_key");
            return firecrawl(apiKey, search, signal);
          }
          return searxng(settings, search, signal);
        });

        const { results, droppedAny } = normalize(payload.results, search);
        if (!results.length) throw new Failure("empty_results");
        fallback_trace.push({ engine, status: "ok" });
        const rawSummary = "summary" in payload ? text(payload.summary) : "";
        const citationUrlChars = results.reduce(
          (total, row) => total + row.url.length,
          0,
        );
        const canKeepSummary =
          engine === "gemini" &&
          !droppedAny &&
          citationUrlChars + rawSummary.length < MAX_ANSWER_OUTPUT_BUDGET;
        const summary = canKeepSummary ? rawSummary : "";
        const ignored_params = mergeIgnored(
          baseIgnored,
          engineIgnoredParams(engine, search, languageSourceKey),
        );
        const output: SearchOutput = {
          engine_used: engine,
          mode_used: mode,
          ...(options?.modeDecision
            ? { mode_decision: options.modeDecision }
            : {}),
          fallback_trace,
          ignored_params,
          results,
          raw_count: payload.results.length,
          cached: false,
          ...(summary ? { summary } : {}),
        };
        cache.set(cacheKey, {
          until: Date.now() + 900_000,
          output: structuredClone({
            ...output,
            ignored_params: [],
            mode_decision: undefined,
          }),
        });
        if (cache.size > 256) cache.delete(cache.keys().next().value!);
        return output;
      } catch (error) {
        parent?.throwIfAborted();
        fallback_trace.push({ engine, status: reason(error, signal) });
      }
    }
    return {
      engine_used: null,
      mode_used: mode,
      ...(options?.modeDecision ? { mode_decision: options.modeDecision } : {}),
      fallback_trace,
      ignored_params: mergeIgnored(baseIgnored, []),
      results: [],
    };
  };
}
