import {
  isBlockedHostnameOrIp,
  SsrFBlockedError,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  coerceSecretRef,
  resolveSecretRefValues,
} from "openclaw/plugin-sdk/secret-ref-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

type Config = OpenClawPluginApi["config"];

export const searchModes = [
  "general",
  "news",
  "tech",
  "academic",
  "social",
  "images",
] as const;
export type SearchMode = (typeof searchModes)[number];

export const searchEngines = [
  "gemini",
  "brave",
  "anysearch",
  "firecrawl",
  "searxng",
] as const;
export type SearchEngine = (typeof searchEngines)[number];

const envKeys = {
  geminiApiKey: "GEMINI_API_KEY",
  braveApiKey: "BRAVE_API_KEY",
  anySearchApiKey: "ANYSEARCH_API_KEY",
  firecrawlApiKey: "FIRECRAWL_API_KEY",
} as const;
export type CredentialKeyName = keyof typeof envKeys;

export class Failure extends Error {}

export function reason(error: unknown, signal?: AbortSignal): string {
  if (
    signal?.aborted ||
    (error instanceof Error && error.name === "TimeoutError")
  )
    return "timeout";
  if (error instanceof Failure) return error.message;
  if (error instanceof SsrFBlockedError) return "ssrf_blocked";
  for (
    let cause = error, depth = 0;
    cause instanceof Error && depth < 5;
    cause = cause.cause, depth++
  ) {
    if (
      "code" in cause &&
      ["ENOTFOUND", "ENODATA"].includes(String(cause.code))
    )
      return "dns_not_found";
  }
  return "network_error";
}

export function deadline(ms: number, parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

export async function abortable<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(operation)
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", onAbort);
      });
  });
}

function parseChains(
  raw: unknown,
): Partial<Record<SearchMode, readonly SearchEngine[]>> | undefined {
  const obj = record(raw);
  const out: Partial<Record<SearchMode, readonly SearchEngine[]>> = {};
  let hasAny = false;
  for (const mode of searchModes) {
    const list = obj[mode];
    if (!Array.isArray(list)) continue;
    const valid = Array.from(
      new Set(
        list.filter(
          (item): item is SearchEngine =>
            typeof item === "string" &&
            (searchEngines as readonly string[]).includes(item),
        ),
      ),
    );
    if (valid.length > 0) {
      out[mode] = valid;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export function settings(config: Config) {
  const values = config.plugins?.entries?.["search-mesh"]?.config ?? {};
  const chains = parseChains(values.chains);

  async function optionalKey(
    name: CredentialKeyName,
  ): Promise<string | undefined> {
    const input = values[name];
    const ref = coerceSecretRef(input, config.secrets?.defaults);
    if (ref) {
      try {
        const resolved = await resolveSecretRefValues([ref], { config });
        const value = text(resolved.values().next().value);
        if (value) return value;
      } catch {
        // Continue to the environment fallback without exposing resolver errors.
      }
    } else if (text(input)) {
      return text(input);
    }
    const value = text(process.env[envKeys[name]]);
    return value || undefined;
  }

  return {
    geminiModel: text(values.geminiModel) || "gemini-2.5-flash",
    searxngUrl:
      text(values.searxngUrl) ||
      "https://searxng.ai-planet.knative.weii.cloud/search?format=json",
    ...(chains ? { chains } : {}),
    optionalKey,
    async key(name: CredentialKeyName) {
      const value = await optionalKey(name);
      if (!value) throw new Failure("missing_credential");
      return value;
    },
  };
}

export type Settings = {
  geminiModel: string;
  searxngUrl: string;
  chains?: Partial<Record<SearchMode, readonly SearchEngine[]>>;
  key(name: CredentialKeyName): Promise<string>;
  optionalKey?(name: CredentialKeyName): Promise<string | undefined>;
};
export type Trace = { engine: string; status: string }[];

export async function resolveOptionalKey(
  cfg: Settings,
  name: CredentialKeyName,
): Promise<string | undefined> {
  if (cfg.optionalKey) return cfg.optionalKey(name);
  try {
    return await cfg.key(name);
  } catch (error) {
    if (error instanceof Failure && error.message === "missing_credential") {
      return undefined;
    }
    throw error;
  }
}

export function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function rows(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function choice<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  if (value === undefined) return fallback;
  if (typeof value === "string" && allowed.includes(value as T))
    return value as T;
  throw new Failure("invalid_mode_or_freshness");
}

export function positiveInt(
  value: unknown,
  fallback: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= max
  )
    return value;
  throw new Failure("invalid_integer");
}

export function httpUrl(input: unknown): URL | undefined {
  const url = URL.parse(text(input));
  if (
    url &&
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password
  )
    return url;
}

export function publicUrl(input: unknown): URL {
  const url = httpUrl(input);
  if (!url) throw new Failure("invalid_url");
  if (isBlockedHostnameOrIp(url.hostname)) throw new Failure("ssrf_blocked");
  return url;
}

export async function bodyText(
  response: Response,
  cap = 2_000_000,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = "";
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return result + decoder.decode();
      length += chunk.value.byteLength;
      if (length > cap) throw new Failure("response_too_large");
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function request(
  url: string | URL,
  init: RequestInit,
  allowErrorResponse = false,
): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: "error" });
  if (!response.ok && !allowErrorResponse) {
    void response.body?.cancel().catch(() => {});
    throw new Failure(`http_${response.status}`);
  }
  return response;
}

export function post(
  url: string,
  body: unknown,
  signal: AbortSignal,
  headers: Record<string, string>,
  allowErrorResponse = false,
) {
  return request(
    url,
    {
      method: "POST",
      body: JSON.stringify(body),
      signal,
      headers: { "content-type": "application/json", ...headers },
    },
    allowErrorResponse,
  );
}

export async function json(response: Response, secret = "") {
  return record(redactPayload(JSON.parse(await bodyText(response)), secret));
}

export function redactPayload(value: unknown, secret: string): unknown {
  if (!secret) return value;
  if (typeof value === "string") return value.replaceAll(secret, "[redacted]");
  if (Array.isArray(value))
    return value.map((item) => redactPayload(item, secret));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        redactPayload(item, secret),
      ]),
    );
  }
  return value;
}

export function bearer(key: string) {
  return { authorization: `Bearer ${key}` };
}
