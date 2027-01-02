import { json, record, request, rows, text } from "./shared.js";

const BRAVE_ENDPOINT = "https://api.search.brave.com/res/v1/web/search";

const BRAVE_FRESHNESS = {
  day: "pd",
  week: "pw",
  month: "pm",
  year: "py",
  any: undefined,
} as const;

export function toBraveLanguage(language: string): string | undefined {
  const normalized = language.toLowerCase();
  const parts = normalized.split("-");
  const primary = parts[0] ?? "";
  if (primary === "zh") {
    if (
      parts.includes("hant") ||
      parts.includes("tw") ||
      parts.includes("hk") ||
      parts.includes("mo")
    ) {
      return "zh-hant";
    }
    return "zh-hans";
  }
  if (primary === "pt") {
    if (parts.includes("br")) return "pt-br";
    if (parts.includes("pt")) return "pt-pt";
  }
  return /^[a-z]{2}$/.test(primary) ? primary : undefined;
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
  if (params.country) {
    url.searchParams.set("country", params.country);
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
