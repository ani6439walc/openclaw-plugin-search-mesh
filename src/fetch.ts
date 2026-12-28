import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import {
  fetchWithSsrFGuard,
  resolvePinnedHostname,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { anySearchExtract, openAnySearch } from "./anysearch.js";
import {
  abortable,
  bearer,
  bodyText,
  choice,
  deadline,
  Failure,
  json,
  positiveInt,
  post,
  publicUrl,
  reason,
  record,
  text,
  type Settings,
  type Trace,
} from "./shared.js";

export const fetchModes = ["auto", "fast", "render"] as const;
const apacheOrNginxStatus = /^\s*(?:404\s+not found|410\s+gone)\s*$/i;
const spa = /__NEXT_DATA__|\bid=["'](?:root|app|__next)["']|enable javascript/i;
const loginPath = /\/(?:sign[-_]?in|log[-_]?in|authenticate)(?:\/|$)/i;
const authGate =
  /^(?:(?:to (?:continue|view [\w ]+),\s*)?(?:please\s+)?(?:sign[ -]?in|log[ -]?in|subscribe) to (?:continue|read|view|access)\b|you (?:must|need to) (?:be (?:signed[ -]?in|logged[ -]?in|authenticated)|sign[ -]?in|log[ -]?in|authenticate)\b|(?:authentication|a subscription) is required to (?:continue|read|view|access)\b)/i;
const captchaGate =
  /^(?:(?:please\s+)?(?:verify|confirm|prove) (?:that )?you(?: are |['’]re )(?:a human|human|not a robot)\b|(?:please\s+)?(?:complete|pass) (?:the |a )?(?:(?:browser|security|human|robot) (?:check|verification|challenge)|captcha)\b|(?:checking|reviewing) (?:your browser|the security of your connection)\b|(?:please\s+)?enable javascript and cookies to continue\b|(?:human|browser|security) verification (?:is )?required\b)/i;
const wallExplanation =
  /^(?:why (?:am i seeing this|have i been blocked)|what can i do to resolve this|(?:you|your (?:request|connection|account|browser)) (?:have been|has been|is being|will (?:be|take)|must be)|this (?:page|website|service|security (?:verification|check)) (?:uses|is using|is required|keeps)|(?:the (?:action|result)|our security service) (?:you just performed|will be used|has blocked|protects)|(?:you can email|contact) (?:the (?:site|website) owner|your (?:administrator|organization))|cookies are required for|authenticate with your organization|consult your organization's privacy policy|your account (?:preferences|uses single sign-on)|your credentials are managed by|cloudflare is reviewing the security of your connection|(?:cloudflare )?ray id\b|performance (?:and|&) security by cloudflare)/i;

const markupBudget = 200 * 1024;
const htmlWhitespace = " \t\n\r\f";
const rawTextTags = new Set(["script", "style", "textarea"]);
const inertTags = new Set(["template", "noscript", "code", "pre"]);

function activeControls(body: string, collectText = false) {
  const html = body.slice(0, markupBudget);
  const lower = html.replace(/[A-Z]/g, (char) => char.toLowerCase());
  let cursor = 0;
  let inForm = false;
  let action = "";
  let password = false;
  let identity = false;
  let searchForm = false;
  const inert: string[] = [];
  let login = false;
  let challenge = false;
  const visible: string[] = [];

  // Each scan consumes the tag or its attributes before moving on.
  while (cursor < html.length) {
    const next = html.indexOf("<", cursor);
    if (collectText && inert.length === 0 && cursor !== next) {
      visible.push(html.slice(cursor, next === -1 ? undefined : next));
    }
    if (next === -1) break;
    cursor = next + 1;
    const start = next;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end === -1) break;
      cursor = end + 3;
      continue;
    }

    const closing = html[cursor] === "/";
    if (closing) cursor++;
    const nameStart = cursor;
    while (cursor < html.length && /[a-z0-9-]/.test(lower[cursor])) cursor++;
    const tag = lower.slice(nameStart, cursor);
    if (
      !tag ||
      (!htmlWhitespace.includes(html[cursor] ?? ">") &&
        ![">", "/"].includes(html[cursor]))
    )
      continue;

    const attrs: Record<string, string> = {};
    while (
      cursor < html.length &&
      html[cursor] !== ">" &&
      html[cursor] !== "<"
    ) {
      if (htmlWhitespace.includes(html[cursor]) || html[cursor] === "/") {
        cursor++;
        continue;
      }
      const attributeStart = cursor++;
      while (
        cursor < html.length &&
        !("=<>/" + htmlWhitespace).includes(html[cursor])
      )
        cursor++;
      const attribute = lower.slice(attributeStart, cursor);
      while (cursor < html.length && htmlWhitespace.includes(html[cursor]))
        cursor++;
      if (html[cursor] !== "=") continue;
      cursor++;
      while (cursor < html.length && htmlWhitespace.includes(html[cursor]))
        cursor++;
      const quote = html[cursor];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, ++cursor);
        if (end === -1) break;
        if (
          attribute === "type" ||
          attribute === "action" ||
          attribute === "name" ||
          attribute === "autocomplete" ||
          attribute === "role" ||
          attribute === "class" ||
          attribute === "id" ||
          attribute === "src"
        )
          attrs[attribute] = lower.slice(cursor, end);
        cursor = end + 1;
      } else {
        const valueStart = cursor;
        while (
          cursor < html.length &&
          !("<>" + htmlWhitespace).includes(html[cursor])
        )
          cursor++;
        if (
          attribute === "type" ||
          attribute === "action" ||
          attribute === "name" ||
          attribute === "autocomplete" ||
          attribute === "role" ||
          attribute === "class" ||
          attribute === "id" ||
          attribute === "src"
        )
          attrs[attribute] = lower.slice(valueStart, cursor);
      }
    }
    if (html[cursor] !== ">") continue;
    cursor++;
    if (
      collectText &&
      inert.length === 0 &&
      /^(?:p|div|section|h[1-6]|br|li)$/.test(tag)
    )
      visible.push("\n");
    if (!closing && inert.length === 0) {
      challenge ||=
        /(?:^|\s)(?:g-recaptcha|h-captcha|cf-turnstile|cf-chl-[\w-]+|challenge-form)(?:\s|$)/.test(
          `${attrs.class ?? ""} ${attrs.id ?? ""}`,
        ) ||
        (tag === "script" &&
          /\/cdn-cgi\/challenge-platform\//.test(attrs.src ?? ""));
    }
    if (!closing && rawTextTags.has(tag)) {
      // Raw-text elements may contain strings that look like complete tags.
      const endTag = `</${tag}`;
      let end = lower.indexOf(endTag, cursor);
      while (
        end !== -1 &&
        !(htmlWhitespace + ">/").includes(html[end + endTag.length] ?? ">")
      ) {
        end = lower.indexOf(endTag, end + endTag.length);
      }
      if (end === -1) break;
      cursor = end;
    } else if (inertTags.has(tag)) {
      if (!closing) inert.push(tag);
      else if (inert.at(-1) === tag) inert.pop();
    } else if (inert.length === 0 && tag === "form") {
      if (closing && inForm) {
        const settingsForm =
          /\/(?:search|settings|profile|preferences|change-password|reset-password)(?:\/|$)/i.test(
            action,
          );
        login ||=
          !settingsForm &&
          !searchForm &&
          (password || (identity && loginPath.test(action)));
      }
      inForm = !closing;
      action = `/${(attrs.action ?? "").trim().split(/[?#]/, 1)[0]}`;
      password = false;
      identity = false;
      searchForm = attrs.role === "search";
    } else if (inert.length === 0 && !closing && tag === "input" && inForm) {
      password ||=
        attrs.type === "password" && attrs.autocomplete !== "new-password";
      identity ||=
        attrs.type !== "search" &&
        (attrs.type === "email" ||
          /^(?:username|email|login|signin|identifier)$/.test(
            attrs.name ?? "",
          ));
    }
  }
  return { login, challenge, visibleText: visible.join("") };
}

function detectBlock(
  body: string,
  status: number,
  url: URL,
  redirected: boolean,
  article?: { text: string; title: string },
  html = false,
) {
  const accessDenied = status === 401 || status === 403;
  const authRoute =
    (accessDenied || redirected) &&
    (loginPath.test(url.pathname) || /^\/auth\/?$/.test(url.pathname));
  const inspected =
    html && !article?.text ? activeControls(body, true) : undefined;
  const content =
    article?.text || inspected?.visibleText || (/^\s*</.test(body) ? "" : body);
  const paragraphs = content
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  const prose: number[] = [];
  let auth = authGate.test(article?.title ?? "");
  let challenge = captchaGate.test(article?.title ?? "");
  for (const paragraph of paragraphs) {
    if (/^(?:>|\x60{3}|~{3})/.test(paragraph)) continue;
    const heading = /^#{1,6}\s+/.test(paragraph);
    let independent = 0;
    for (const sentence of paragraph
      .replace(/^#{1,6}\s+/, "")
      .split(/(?<=[.!?])\s+|\n+/)) {
      const line = sentence.trim().replace(/^[-*]\s+/, "");
      if (captchaGate.test(line)) challenge = true;
      else if (authGate.test(line)) auth = true;
      else if (!heading && !wallExplanation.test(line))
        independent += line.length;
    }
    prose.push(independent);
  }
  const proseLength = prose.reduce((total, length) => total + length, 0);
  const substantialParagraphs = prose.filter((length) => length >= 60).length;
  const readable =
    proseLength >= 200 &&
    (proseLength >= content.length / 2 || substantialParagraphs >= 2);

  // Keep educational material, even when it quotes the same instructions as a gate.
  if (!accessDenied && readable) return;

  const controls = inspected ?? (html ? activeControls(body) : undefined);
  const challengeReference =
    /\b(?:cf-chl-[\w-]+|cloudflare ray id\s*[:：]\s*[a-f\d]+)\b/i.test(content);
  if (!accessDenied && !authRoute && auth && challenge) return;
  if (
    challenge ||
    (accessDenied && (challengeReference || controls?.challenge))
  ) {
    throw new Failure("captcha_detected");
  }
  if (authRoute || auth || controls?.login) {
    throw new Failure("login_wall_detected");
  }
}

function extractHtml(html: string) {
  const doc = parseHTML(html).document;
  const article = new Readability(doc as unknown as Document, {
    charThreshold: 200,
    maxElemsToParse: 20_000,
  }).parse();
  if (!article?.content) return { text: "", title: "" };
  const parsed = parseHTML(article.content).document;
  for (const heading of parsed.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
    heading.prepend(`${"#".repeat(Number(heading.localName.slice(1)))} `);
  }
  for (const item of parsed.querySelectorAll("li")) item.prepend("- ");
  for (const element of parsed.querySelectorAll(
    "p,div,section,h1,h2,h3,h4,h5,h6,pre,blockquote,li,br",
  )) {
    element.append("\n\n");
  }
  return {
    text: (parsed.textContent ?? parsed.documentElement?.textContent ?? "")
      .replace(/\n[ \t]*\n(?:\s*\n)*/g, "\n\n")
      .trim(),
    title: article.title ?? "",
  };
}

type Page = { text: string; title: string; url: string; status: number };

async function direct(url: URL, signal: AbortSignal): Promise<Page> {
  const guarded = await fetchWithSsrFGuard({
    url: url.href,
    signal,
    capture: false,
    maxRedirects: 5,
    init: { headers: { accept: "text/markdown, text/html, text/plain;q=0.9" } },
  });
  const { response, finalUrl } = guarded;
  try {
    if (response.status === 404 || response.status === 410)
      throw new Failure(`http_${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    const body = await bodyText(response);
    const target = publicUrl(finalUrl);
    const html =
      /html|xhtml/i.test(contentType) ||
      /^\s*(?:<!doctype html|<html\b)/i.test(body);
    if (response.status !== 200) {
      detectBlock(
        body,
        response.status,
        target,
        target.href !== url.href,
        undefined,
        html,
      );
      throw new Failure(`http_${response.status}`);
    }
    let article: { text: string; title: string };
    try {
      article = html ? extractHtml(body) : { text: body.trim(), title: "" };
    } catch {
      detectBlock(
        body,
        response.status,
        target,
        target.href !== url.href,
        undefined,
        html,
      );
      throw new Failure("extraction_failed");
    }
    if (
      !html &&
      contentType &&
      !/^(?:text\/|application\/(?:json|[\w.+-]+\+json))/i.test(contentType)
    )
      throw new Failure("unsupported_content_type");
    detectBlock(
      body,
      response.status,
      target,
      target.href !== url.href,
      article,
      html,
    );
    if (article.text.length < 200)
      throw new Failure(spa.test(body) ? "spa_shell" : "insufficient_content");
    return { ...article, url: target.href, status: response.status };
  } finally {
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    await guarded.release();
  }
}

function upstreamStatus(value: unknown, fallback = 200): number {
  return typeof value === "number" && Number.isInteger(value)
    ? value
    : fallback;
}

async function remoteTarget(
  input: unknown,
  original: URL,
  signal: AbortSignal,
): Promise<URL> {
  const target = publicUrl(text(input) || original.href);
  if (target.hostname !== original.hostname) {
    await abortable(signal, () => resolvePinnedHostname(target.hostname));
  }
  return target;
}

function isFirecrawlDnsFailure(response: Record<string, unknown>): boolean {
  const data = record(response.data);
  const metadata = record(data.metadata);
  const scopes = [
    response,
    record(response.error),
    data,
    record(data.error),
    metadata,
    record(metadata.error),
  ];
  const messages = scopes
    .flatMap((scope) => [scope.error, scope.message])
    .map(text);
  if (
    messages.some((message) =>
      /\b(?:EAI_AGAIN|SERVFAIL|timeout|timed out|temporary|transient)\b/i.test(
        message,
      ),
    )
  ) {
    return false;
  }
  return (
    scopes.some((scope) => scope.code === "SCRAPE_DNS_RESOLUTION_ERROR") ||
    messages.some((message) =>
      /\b(?:SCRAPE_DNS_RESOLUTION_ERROR|ENOTFOUND|NXDOMAIN|DNS (?:resolution|lookup) fail(?:ed|ure)|failed to resolve (?:the )?(?:host(?:name)?|domain))\b/i.test(
        message,
      ),
    )
  );
}

async function firecrawl(
  url: URL,
  settings: Settings,
  signal: AbortSignal,
): Promise<Page> {
  const key = await settings.key("firecrawlApiKey");
  signal.throwIfAborted();
  const http = await post(
    "https://api.firecrawl.dev/v2/scrape",
    {
      url: url.href,
      formats: ["markdown"],
      onlyMainContent: true,
      maxAge: 172_800_000,
      timeout: 20_000,
    },
    signal,
    bearer(key),
    true,
  );
  // Firecrawl delivers structured errors on non-2xx responses as well.
  const response: Record<string, unknown> = await json(http, key).catch(
    (error: unknown) => {
      if (http.ok) throw error;
      return {};
    },
  );
  if (isFirecrawlDnsFailure(response)) throw new Failure("dns_not_found");
  if (!http.ok) {
    const prefix = http.status === 404 || http.status === 410 ? "backend_" : "";
    throw new Failure(`${prefix}http_${http.status}`);
  }
  const data = record(response.data);
  const metadata = record(data.metadata);
  const pageStatus = upstreamStatus(metadata.statusCode);
  if (pageStatus === 404 || pageStatus === 410)
    throw new Failure(`http_${pageStatus}`);
  const target = await remoteTarget(
    metadata.url ?? metadata.sourceURL,
    url,
    signal,
  );
  const content = text(data.markdown);
  detectBlock(content, pageStatus, target, target.href !== url.href, {
    text: content,
    title: text(metadata.title),
  });
  if (pageStatus >= 400) throw new Failure(`http_${pageStatus}`);
  if (response.success === false) throw new Failure("backend_error");
  return {
    text: content,
    title: text(metadata.title),
    url: target.href,
    status: pageStatus,
  };
}

async function anysearch(
  url: URL,
  settings: Settings,
  signal: AbortSignal,
): Promise<Page> {
  const key = await settings.key("anySearchApiKey");
  const call = await openAnySearch(key, signal);
  const page = await anySearchExtract(call, url.href);
  const target = await remoteTarget(page.url, url, signal);
  detectBlock(page.text, 200, target, target.href !== url.href, page);
  if (apacheOrNginxStatus.test(page.text))
    throw new Failure(page.text.includes("404") ? "http_404" : "http_410");
  return { text: page.text, title: page.title, url: target.href, status: 200 };
}

const terminal = new Set([
  "ssrf_blocked",
  "dns_not_found",
  "http_404",
  "http_410",
  "login_wall_detected",
  "captcha_detected",
]);

export async function runFetch(
  args: Record<string, unknown>,
  settings: Settings,
  parent?: AbortSignal,
  transformText?: (markdown: string) => string,
) {
  parent?.throwIfAborted();
  const mode = choice(args.mode, fetchModes, "auto");
  const maxChars = positiveInt(args.maxChars, 20_000, Number.MAX_SAFE_INTEGER);
  const chain = deadline(35_000, parent);
  const fallback_trace: Trace = [];
  const input = text(args.url);
  const failure = (why: string) => {
    const common = { reason: why, url: input, fallback_trace };
    if (why === "login_wall_detected")
      return {
        ...common,
        status: "auth_required",
        next_action:
          "Retry with the browser tool (profile=openclaw) using the user's logged-in session.",
      };
    if (why === "captcha_detected")
      return {
        ...common,
        status: "captcha_blocked",
        next_action:
          "Stop and report the CAPTCHA block to the user; do not attempt to bypass.",
      };
    return { ...common, status: "error" };
  };
  let url: URL;
  try {
    url = publicUrl(input);
  } catch (error) {
    return failure(reason(error));
  }
  url.hash = "";
  let validated = false;
  const remote = (get: typeof firecrawl) => async (signal: AbortSignal) => {
    if (!validated) {
      await resolvePinnedHostname(url.hostname);
      validated = true;
    }
    signal.throwIfAborted();
    return get(url, settings, signal);
  };
  const tiers = {
    direct: {
      timeout: 10_000,
      execute: (signal: AbortSignal) => direct(url, signal),
    },
    firecrawl: { timeout: 20_000, execute: remote(firecrawl) },
    anysearch: { timeout: 15_000, execute: remote(anysearch) },
  };
  const order =
    mode === "fast"
      ? (["direct"] as const)
      : mode === "render"
        ? (["firecrawl", "anysearch"] as const)
        : (["direct", "firecrawl", "anysearch"] as const);
  for (const engine of order) {
    if (chain.aborted) break;
    const tier = tiers[engine];
    const signal = deadline(tier.timeout, chain);
    try {
      const page = await abortable(signal, () => tier.execute(signal));
      // The response reader bounds the input. Transform before applying the output budget.
      const output = transformText ? transformText(page.text) : page.text;
      if (!output) throw new Failure("empty_content");
      fallback_trace.push({ engine, status: "ok" });
      return {
        status: "ok",
        engine_used: engine,
        url: url.href,
        finalUrl: page.url,
        http_status: page.status,
        title: page.title.slice(0, 512),
        text: output.slice(0, maxChars),
        truncated: output.length > maxChars,
        fallback_trace,
      };
    } catch (error) {
      parent?.throwIfAborted();
      const why = reason(error, signal);
      fallback_trace.push({ engine, status: why });
      if (terminal.has(why)) return failure(why);
    }
  }
  return failure(
    chain.aborted
      ? "timeout"
      : (fallback_trace.at(-1)?.status ?? "unavailable"),
  );
}
