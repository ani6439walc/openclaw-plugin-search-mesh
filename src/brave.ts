import { json, record, request, rows, text } from "./shared.js";

const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

const BRAVE_FRESHNESS = {
  day: "pd",
  week: "pw",
  month: "pm",
  year: "py",
  any: undefined,
} as const;

// Official Brave Web Search API supported country codes.
const BRAVE_COUNTRIES = new Set([
  "ALL",
  "AR",
  "AU",
  "AT",
  "BE",
  "BR",
  "CA",
  "CL",
  "CN",
  "DE",
  "DK",
  "ES",
  "FI",
  "FR",
  "GB",
  "GR",
  "HK",
  "ID",
  "IN",
  "IT",
  "JP",
  "KR",
  "MX",
  "MY",
  "NL",
  "NO",
  "NZ",
  "PH",
  "PL",
  "PT",
  "RU",
  "SA",
  "SE",
  "TR",
  "TW",
  "US",
  "ZA",
  "CH",
]);

// Official Brave Web Search API supported search_lang enum values.
const BRAVE_SEARCH_LANGS = new Set([
  "ar",
  "eu",
  "bn",
  "bg",
  "ca",
  "zh-hans",
  "zh-hant",
  "hr",
  "cs",
  "da",
  "nl",
  "en",
  "en-gb",
  "et",
  "fi",
  "fr",
  "gl",
  "de",
  "el",
  "gu",
  "he",
  "hi",
  "hu",
  "is",
  "it",
  "jp",
  "kn",
  "ko",
  "lv",
  "lt",
  "ms",
  "ml",
  "mr",
  "nb",
  "pl",
  "pt-br",
  "pt-pt",
  "pa",
  "ro",
  "ru",
  "sr",
  "sk",
  "sl",
  "es",
  "sv",
  "ta",
  "te",
  "th",
  "tr",
  "uk",
  "vi",
]);

export function toBraveCountry(country: string): string | undefined {
  const upper = country.trim().toUpperCase();
  return BRAVE_COUNTRIES.has(upper) ? upper : undefined;
}

export function toBraveLanguage(language: string): string | undefined {
  const normalized = language.toLowerCase();
  const parts = normalized.split("-");
  const primary = parts[0] ?? "";
  const subtags = parts.slice(1);
  if (primary === "zh") {
    if (
      subtags.includes("hant") ||
      subtags.includes("tw") ||
      subtags.includes("hk") ||
      subtags.includes("mo")
    ) {
      return "zh-hant";
    }
    return "zh-hans";
  }
  if (primary === "pt") {
    if (subtags.includes("br")) return "pt-br";
    if (subtags.includes("pt")) return "pt-pt";
    // Bare "pt" is not in Brave's search_lang enum.
    return undefined;
  }
  if (primary === "en") {
    return subtags.includes("gb") ? "en-gb" : "en";
  }
  if (primary === "ja") {
    return "jp";
  }
  if (primary === "no") {
    return "nb";
  }
  return BRAVE_SEARCH_LANGS.has(primary) ? primary : undefined;
}

export function toBraveFreshness(
  freshness: keyof typeof BRAVE_FRESHNESS,
  dateAfter?: string,
  dateBefore?: string,
): string | undefined {
  if (dateAfter || dateBefore) {
    const from = dateAfter ?? "1970-01-01";
    const today = new Date().toISOString().slice(0, 10);
    const to = dateBefore ?? (today >= from ? today : from);
    return `${from}to${to}`;
  }
  return BRAVE_FRESHNESS[freshness];
}

export type BraveSearchParams = {
  query: string;
  count: number;
  freshness: keyof typeof BRAVE_FRESHNESS;
  dateAfter?: string;
  dateBefore?: string;
  country?: string;
  language?: string;
  apiKey: string;
};

export async function braveSearch(
  params: BraveSearchParams,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const url = new URL(BRAVE_ENDPOINT);
  url.searchParams.set("q", params.query);
  url.searchParams.set("count", String(params.count));
  const country = params.country ? toBraveCountry(params.country) : undefined;
  if (country) {
    url.searchParams.set("country", country);
  }
  const searchLang = params.language
    ? toBraveLanguage(params.language)
    : undefined;
  if (searchLang) {
    url.searchParams.set("search_lang", searchLang);
  }
  const freshness = toBraveFreshness(
    params.freshness,
    params.dateAfter,
    params.dateBefore,
  );
  if (freshness) {
    url.searchParams.set("freshness", freshness);
  }

  const response = await json(
    await request(url, {
      method: "GET",
      signal,
      headers: {
        "X-Subscription-Token": params.apiKey,
        accept: "application/json",
      },
    }),
    params.apiKey,
  );

  const web = record(response.web);
  const results = rows(web.results).map((entry) => {
    const row = record(entry);
    return {
      url: row.url,
      title: row.title,
      snippet: text(row.description),
      published_at: text(row.page_age ?? row.age) || undefined,
    };
  });
  return { results };
}
