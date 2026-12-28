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
  /^(?:(?:to (?:continue|view [\w ]+), ?)?(?:please )?(?:sign[ -]?in|log[ -]?in|subscribe) to (?:continue|read|view|access)\b|you (?:must|need to) (?:be (?:signed[ -]?in|logged[ -]?in|authenticated)|sign[ -]?in|log[ -]?in|authenticate)\b|(?:authentication|a subscription) is required to (?:continue|read|view|access)\b)/i;
const captchaGate =
  /^(?:(?:please )?(?:verify|confirm|prove) (?:that )?you(?: are |['’]re )(?:a human|human|not a robot)\b|(?:please )?(?:complete|pass) (?:the |a )?(?:(?:browser|security|human|robot) (?:check|verification|challenge)|captcha)\b|(?:human|browser|security) verification (?:is )?required\b)/i;
const challengeGuidance =
  /\benable javascript and cookies (?:to continue|so your browser can complete (?:this |the )?verification)\b/i;
const wallExplanation =
  /^(?:why (?:am i seeing this|have i been blocked)|what can i do to resolve this|(?:you|your (?:request|connection|account|browser)) (?:have been|has been|is being|will (?:be|take)|must be)|this (?:page|website|service|security (?:verification|check)) (?:uses|is using|is required|keeps)|(?:the (?:action|result)|our security service) (?:you just performed|will be used|has blocked|protects)|(?:you can email|contact) (?:the (?:site|website) owner|your (?:administrator|organization))|cookies are required for|authenticate with your organization|consult your organization's privacy policy|your account (?:preferences|uses single sign-on)|your credentials are managed by|cloudflare is reviewing the security of your connection|(?:cloudflare )?ray id\b|performance (?:and|&) security by cloudflare)/i;

const markupBudget = 200 * 1024;
const htmlWhitespace = " \t\n\r\f";
const rawTextTags = new Set(["script", "style", "textarea", "title"]);
const inertTags = new Set([
  "template",
  "noscript",
  "code",
  "pre",
  "blockquote",
]);
const executableScriptType =
  /^(?:|module|application\/(?:x-)?(?:java|ecma)script|text\/(?:javascript(?:1\.[0-5])?|(?:x-)?(?:java|ecma)script|jscript|livescript))$/;

const inspectedAttributes = new Set([
  "type",
  "action",
  "name",
  "autocomplete",
  "role",
  "class",
  "id",
  "src",
  "form",
  "formaction",
]);
const associationTags = new Set(["input", "button", "select", "textarea"]);
type Credentials = {
  password: boolean;
  identity: boolean;
  loginSubmit: boolean;
};
type Form = Credentials & { action: string; search: boolean; closed: boolean };

function newCredentials(): Credentials {
  return { password: false, identity: false, loginSubmit: false };
}

function exactIdentifier(value: string): string {
  if (!value.includes("&")) return value;
  const doc = parseHTML(
    `<span data-id="${value.replaceAll('"', "&quot;")}"></span>`,
  ).document;
  return doc.querySelector("span")?.getAttribute("data-id") ?? value;
}

function actionPath(value: string | undefined): string {
  return `/${(value ?? "").trim().split(/[?#]/, 1)[0]}`;
}

function projectMarkup(body: string, markdown = false, fullHtmlText = false) {
  const html = markdown || fullHtmlText ? body : body.slice(0, markupBudget);
  const lower = html.replace(/[A-Z]/g, (char) => char.toLowerCase());
  let cursor = 0;
  let activeForm: Form | undefined;
  const forms: Form[] = [];
  const ownersById = new Map<string, Form | null>();
  const external = new Map<string, Credentials>();
  const inert: string[] = [];
  let widget = false;
  let shellMarker = false;
  let challengeRuntime = false;
  const visible: string[] = [];
  let title = "";
  let quoteParagraph = false;
  const markdownBoundary = /[<\x60\n]/g;
  const findCodeEnd = codeSpanLookahead(html);

  // A recognized block owns its contents. Move straight past it before
  // considering delimiters from the other syntax.
  while (cursor < html.length) {
    const mixed = markdown && inert.length === 0;
    if (mixed && (cursor === 0 || html[cursor - 1] === "\n")) {
      const end = lineEnd(html, cursor);
      const line = html.slice(cursor, end).replace(/\r$/, "");
      const fence = openingFence(line);
      const quoted = /^ {0,3}>[ \t]?(.*)/.exec(line);
      if (fence) {
        cursor = skipFence(html, end + 1, fence);
        visible.push("\n\n");
        quoteParagraph = false;
        continue;
      }
      if (
        quoted ||
        (quoteParagraph &&
          line.trim() &&
          !startsBlock(line) &&
          !/^ {0,3}</.test(line)) ||
        /^(?: {4}|\t)/.test(line)
      ) {
        quoteParagraph = quoted ? Boolean(quoted[1].trim()) : quoteParagraph;
        cursor = end + 1;
        visible.push("\n");
        continue;
      }
      quoteParagraph = false;
    }

    markdownBoundary.lastIndex = cursor;
    const next = mixed
      ? (markdownBoundary.exec(html)?.index ?? -1)
      : html.indexOf("<", cursor);
    if (inert.length === 0 && cursor !== next) {
      visible.push(html.slice(cursor, next === -1 ? undefined : next));
    }
    if (next === -1) break;
    cursor = next + 1;
    if (mixed && html[next] === "\n") {
      visible.push("\n");
      continue;
    }
    if (mixed && html[next] === "`") {
      while (html[cursor] === "`") cursor++;
      let before = next;
      while (before > 0 && html[before - 1] === "\\") before--;
      const escaped = (next - before) % 2;
      const end = findCodeEnd(cursor, cursor - next - escaped);
      if (end !== undefined) {
        visible.push(escaped ? "` " : " ");
        cursor = end;
      } else {
        visible.push(html.slice(next, cursor));
      }
      continue;
    }

    const start = next;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      if (end === -1) break;
      cursor = end + 3;
      if (inert.length === 0) visible.push(" ");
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
    ) {
      if (inert.length === 0) visible.push(html.slice(start, cursor));
      continue;
    }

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
      const keep =
        start < markupBudget &&
        inspectedAttributes.has(attribute) &&
        !Object.hasOwn(attrs, attribute);
      if (html[cursor] !== "=") {
        if (keep) attrs[attribute] = "";
        continue;
      }
      cursor++;
      while (cursor < html.length && htmlWhitespace.includes(html[cursor]))
        cursor++;
      const quote = html[cursor];
      let end: number;
      if (quote === '"' || quote === "'") {
        end = html.indexOf(quote, ++cursor);
        if (end === -1) break;
      } else {
        end = cursor;
        while (
          end < html.length &&
          !("<>" + htmlWhitespace).includes(html[end])
        )
          end++;
      }
      if (keep && end <= markupBudget)
        attrs[attribute] =
          attribute === "id" || attribute === "form"
            ? exactIdentifier(html.slice(cursor, end))
            : lower.slice(cursor, end);
      cursor = end + Number(quote === '"' || quote === "'");
    }
    if (html[cursor] !== ">") continue;
    cursor++;
    const inspect = cursor <= markupBudget;
    if (
      inert.length === 0 &&
      /^(?:p|div|section|article|h[1-6]|br|li)$/.test(tag)
    )
      visible.push("\n");
    if (inspect && inert.length === 0) {
      if (tag === "form") {
        if (closing && activeForm) activeForm.closed = true;
        activeForm = closing
          ? undefined
          : {
              ...newCredentials(),
              action: actionPath(attrs.action),
              search: attrs.role === "search",
              closed: false,
            };
        if (activeForm) forms.push(activeForm);
      }
      if (!closing) {
        if (attrs.id && !ownersById.has(attrs.id) && !inertTags.has(tag)) {
          ownersById.set(
            attrs.id,
            tag === "form" ? (activeForm ?? null) : null,
          );
        }
        const marker = `${(attrs.id ?? "").toLowerCase()} ${attrs.class ?? ""}`;
        if (!inertTags.has(tag) && !rawTextTags.has(tag)) {
          widget ||=
            /(?:^|\s)(?:g-recaptcha|h-captcha|cf-turnstile)(?:\s|$)/.test(
              marker,
            );
          shellMarker ||=
            /(?:^|\s)(?:cf-chl-[\w-]+|challenge-form)(?:\s|$)/.test(marker);
        }
        if (associationTags.has(tag)) {
          if (Object.hasOwn(attrs, "form")) {
            // Forward references resolve after the same bounded scan. Explicit IDs never inherit the enclosing form.
            const linked = external.get(attrs.form) ?? newCredentials();
            external.set(attrs.form, linked);
            recordControl(linked, tag, attrs);
          } else if (activeForm) {
            recordControl(activeForm, tag, attrs);
          }
        }
      }
    }
    if (!closing && rawTextTags.has(tag)) {
      const endTag = `</${tag}`;
      let end = lower.indexOf(endTag, cursor);
      while (
        end !== -1 &&
        !(htmlWhitespace + ">/").includes(html[end + endTag.length] ?? ">")
      ) {
        end = lower.indexOf(endTag, end + endTag.length);
      }
      if (inspect && inert.length === 0) {
        const executable =
          tag === "script" &&
          executableScriptType.test((attrs.type ?? "").trim());
        const textEnd = end === -1 ? markupBudget : Math.min(end, markupBudget);
        if (tag === "title" && !title) {
          title = html.slice(cursor, textEnd).trim();
        } else if (executable) {
          challengeRuntime ||=
            /\/cdn-cgi\/challenge-platform\//.test(attrs.src ?? "") ||
            /\b(?:window\.)?_cf_chl_opt\b\s*=/.test(
              lower.slice(cursor, textEnd),
            );
        }
      }
      if (end === -1) break;
      cursor = end;
    } else if (inertTags.has(tag)) {
      if (!closing) inert.push(tag);
      else if (inert.at(-1) === tag) inert.pop();
    }
  }
  for (const [id, linked] of external) {
    const form = ownersById.get(id);
    if (!form) continue;
    form.password ||= linked.password;
    form.identity ||= linked.identity;
    form.loginSubmit ||= linked.loginSubmit;
  }
  const login = forms.some(
    (form) =>
      form.closed &&
      !form.search &&
      !/\/(?:search|settings|profile|preferences|change-password|reset-password)(?:\/|$)/i.test(
        form.action,
      ) &&
      (form.password ||
        (form.identity && (form.loginSubmit || loginPath.test(form.action)))),
  );
  return {
    login,
    widget,
    shellMarker,
    challengeRuntime,
    text: visible.join(""),
    title,
  };
}

function recordControl(
  evidence: Credentials,
  tag: string,
  attrs: Record<string, string>,
) {
  if (tag === "input") {
    evidence.password ||=
      attrs.type === "password" && attrs.autocomplete !== "new-password";
    evidence.identity ||=
      attrs.type !== "search" &&
      (attrs.type === "email" ||
        /^(?:username|email|login|signin|identifier)$/.test(attrs.name ?? ""));
  }
  if (
    (tag === "button" && (!attrs.type || attrs.type === "submit")) ||
    (tag === "input" && attrs.type === "submit")
  ) {
    evidence.loginSubmit ||= loginPath.test(actionPath(attrs.formaction));
  }
}

function lineEnd(source: string, start: number): number {
  const end = source.indexOf("\n", start);
  return end === -1 ? source.length : end;
}

function openingFence(line: string): string | undefined {
  const match = /^ {0,3}(\x60{3,}|~{3,})(.*)$/.exec(line);
  if (match && (!match[1].startsWith("`") || !match[2].includes("`")))
    return match[1];
}

function startsBlock(line: string): boolean {
  return (
    Boolean(openingFence(line)) ||
    /^ {0,3}(?:>|#{1,6}\s|[-*+]\s|\d+\.\s)/.test(line)
  );
}

function skipFence(source: string, cursor: number, fence: string): number {
  while (cursor < source.length) {
    const end = lineEnd(source, cursor);
    const closing = /^ {0,3}(\x60+|~+)[ \t]*\r?$/.exec(
      source.slice(cursor, end),
    )?.[1];
    cursor = end + 1;
    if (closing?.startsWith(fence)) break;
  }
  return Math.min(cursor, source.length);
}

function codeSpanLookahead(source: string) {
  const tokens = /\x60+|\n/g;
  const byLength = new Map<number, { runs: RegExpExecArray[]; next: number }>();
  let indexedThrough = 0;

  return (start: number, length: number): number | undefined => {
    if (length === 0) return;
    // Cache the forward lookahead within the current paragraph. An unmatched
    // opening run stays literal and never moves the projection cursor.
    if (start >= indexedThrough) {
      byLength.clear();
      tokens.lastIndex = start;
      indexedThrough = source.length;
      for (
        let token = tokens.exec(source);
        token;
        token = tokens.exec(source)
      ) {
        if (token[0] === "\n") {
          const nextLine = source
            .slice(token.index + 1, lineEnd(source, token.index + 1))
            .replace(/\r$/, "");
          if (!nextLine.trim() || startsBlock(nextLine)) {
            indexedThrough = token.index;
            break;
          }
          continue;
        }
        const size = token[0].length;
        const positions = byLength.get(size) ?? { runs: [], next: 0 };
        positions.runs.push(token);
        byLength.set(size, positions);
      }
    }
    const positions = byLength.get(length);
    if (!positions) return;
    while (
      positions.next < positions.runs.length &&
      positions.runs[positions.next].index < start
    )
      positions.next++;
    const closing = positions.runs[positions.next];
    if (closing) return closing.index + length;
  };
}

function normalizeMarkdownListPrefixes(content: string): string {
  return content.replace(/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/gm, "");
}

function foldWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeWallText(value: string): string {
  const lines: string[] = [];
  for (const raw of value.split("\n")) {
    const line = foldWhitespace(raw);
    // Preserve paragraph boundaries without repeatedly searching newline runs.
    if (line || lines.at(-1)) lines.push(line);
  }
  return lines.join("\n").trimEnd();
}

type PageAssessment =
  | { kind: "readable" | "unresolved_wall" }
  | { kind: "wall"; reason: "login_wall_detected" | "captcha_detected" };

function classifyPage(
  body: string,
  status: number,
  url: URL,
  redirected: boolean,
  extractorTitle = "",
  html = false,
  articleProse?: string,
): PageAssessment {
  const accessDenied = status === 401 || status === 403;
  const authRoute =
    (accessDenied || redirected) &&
    (loginPath.test(url.pathname) || /^\/auth\/?$/.test(url.pathname));
  const htmlSyntax = html || /^\s*<(?:!doctype html|html\b)/i.test(body);
  // Remote full HTML has no separate Readability view. Keep collecting prose
  // within the response budget while structural evidence stays prefix-bound.
  const page = projectMarkup(body, !htmlSyntax, htmlSyntax && !html);
  const content = normalizeWallText(
    htmlSyntax ? page.text : normalizeMarkdownListPrefixes(page.text),
  );
  const titleLines = normalizeWallText(extractorTitle || page.title);
  const title = foldWhitespace(titleLines);
  const extracted =
    articleProse === undefined ? undefined : normalizeWallText(articleProse);
  const proseText = extracted ?? content;
  const paragraphs = proseText.split("\n\n");
  const prose: number[] = [];

  for (const paragraph of paragraphs) {
    const heading = !htmlSyntax && /^#{1,6} /.test(paragraph);
    let independent = 0;
    for (const sentence of paragraph.split(/(?<=[.!?]) |\n/)) {
      const line = sentence.trim();
      if (
        !heading &&
        !captchaGate.test(line) &&
        !authGate.test(line) &&
        !challengeGuidance.test(line) &&
        !wallExplanation.test(line)
      )
        independent += line.length;
    }
    prose.push(independent);
  }
  const proseLength = prose.reduce((total, length) => total + length, 0);
  const substantialParagraphs = prose.filter((length) => length >= 60).length;
  const readable =
    proseLength >= 200 &&
    (proseLength >= proseText.length / 2 || substantialParagraphs >= 2);

  // Keep educational material, even when it quotes the same instructions as a gate.
  if (!accessDenied && readable) return { kind: "readable" };

  const evidence =
    extracted === undefined ? content : `${content}\n${extracted}`;
  const lines = evidence
    .split(/(?<=[.!?]) |\n/)
    .map((line) =>
      htmlSyntax ? line.trim() : line.trim().replace(/^#{1,6} /, ""),
    );
  const auth =
    lines.some((line) => authGate.test(line)) || authGate.test(title);
  const challenge =
    lines.some((line) => captchaGate.test(line)) ||
    captchaGate.test(title) ||
    /^are you (?:a )?robot ?\?$/i.test(title);
  const contentLines = content.split("\n");
  const shellReference = contentLines.some((line) =>
    /^(?:[#*-]+ ?)?(?:cf-chl-[\w-]|__cf_chl_[\w-]|(?:window\.)?_cf_chl_opt ?=|\/cdn-cgi\/challenge-platform\/)/i.test(
      line,
    ),
  );
  const shellHeading =
    /^(?:#+ ?)?(?:just a moment|attention required|checking your browser)[.!…]*(?: ?\| ?cloudflare)?$/i;
  const heading =
    contentLines.some((line) => shellHeading.test(line)) ||
    shellHeading.test(title) ||
    titleLines.split("\n").some((line) => shellHeading.test(line));
  const guidance = challengeGuidance.test(content);
  const provider =
    /\b(?:cloudflare ray id[ \n]?[:：][ \n]?[a-f\d]+\b|cloudflare turnstile challenge\b)/i.test(
      content,
    );
  const marker = shellReference || page.shellMarker;
  const runtime = page.challengeRuntime;
  const widget = page.widget;
  // A shell needs distinct page-level signs. One provider reference, element, or script can occur on a normal page.
  const confirmedShell =
    (runtime && (marker || heading || guidance || provider || widget)) ||
    ((marker || widget || provider) && (heading || guidance));
  if (confirmedShell) return { kind: "wall", reason: "captcha_detected" };
  if (auth && challenge && !accessDenied && !authRoute)
    return { kind: "unresolved_wall" };
  if (challenge) return { kind: "wall", reason: "captcha_detected" };
  if (authRoute || auth || page.login)
    return { kind: "wall", reason: "login_wall_detected" };
  if (
    heading ||
    guidance ||
    provider ||
    marker ||
    runtime ||
    widget ||
    /\b(?:captcha|recaptcha|hcaptcha|turnstile|cloudflare)\b/i.test(content) ||
    contentLines.some((line) =>
      /^(?:#+ ?)?(?:access denied|authentication required|security check|checking access)[.!…]*$/i.test(
        line,
      ),
    )
  ) {
    return { kind: "unresolved_wall" };
  }
  return { kind: "readable" };
}

function requireReadable(...args: Parameters<typeof classifyPage>) {
  const assessment = classifyPage(...args);
  if (assessment.kind === "wall") throw new Failure(assessment.reason);
  if (assessment.kind === "unresolved_wall")
    throw new Failure("unresolved_wall");
}

function extractHtml(html: string) {
  const doc = parseHTML(html).document;
  const article = new Readability(doc as unknown as Document, {
    charThreshold: 200,
    maxElemsToParse: 20_000,
  }).parse();
  if (!article?.content) return { text: "", title: "", prose: undefined };
  const prose = projectMarkup(article.content).text;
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
      .replace(/\n[ \t]*\n(?:[^\S\n]*\n)*/g, "\n\n")
      .trim(),
    title: article.title ?? "",
    prose,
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
      requireReadable(
        body,
        response.status,
        target,
        target.href !== url.href,
        undefined,
        html,
      );
      throw new Failure(`http_${response.status}`);
    }
    let article: { text: string; title: string; prose?: string };
    try {
      article = html ? extractHtml(body) : { text: body.trim(), title: "" };
    } catch {
      requireReadable(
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
    requireReadable(
      body,
      response.status,
      target,
      target.href !== url.href,
      undefined,
      html,
      article.prose,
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
  requireReadable(
    content,
    pageStatus,
    target,
    target.href !== url.href,
    text(metadata.title),
  );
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
  requireReadable(page.text, 200, target, target.href !== url.href, page.title);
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
