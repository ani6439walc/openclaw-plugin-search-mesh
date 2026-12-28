import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as ssrf from "openclaw/plugin-sdk/ssrf-runtime";
import { runFetch } from "../src/fetch.js";
import {
  config,
  fakeDeadlines,
  jsonResponse,
  keyless,
  mockMcp,
  requestBody,
} from "./fixtures.js";

vi.mock(import("openclaw/plugin-sdk/ssrf-runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithSsrFGuard: vi.fn(),
  resolvePinnedHostname: vi.fn(),
}));
const guard = vi.mocked(ssrf.fetchWithSsrFGuard);
const resolveDns = vi.mocked(ssrf.resolvePinnedHostname);
const url = "https://example.com/page";
const article =
  "The report describes an experiment and explains its conclusion. ".repeat(9);
const html = `<html><head><title>Title</title></head><body><main><article><h1>Heading</h1><p>${article}</p></article></main></body></html>`;

function direct(body: string, status = 200, finalUrl = url) {
  guard.mockResolvedValueOnce({
    response: new Response(body, {
      status,
      headers: { "content-type": "text/html" },
    }),
    finalUrl,
    release: vi.fn(async () => {}),
  });
}

beforeEach(() => {
  guard.mockReset();
  resolveDns.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("extracts HTML offline, truncates and avoids cloud services", async () => {
  direct(html);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const outcome = await runFetch({ url, maxChars: 65 }, keyless);
  expect(outcome).toMatchObject({
    status: "ok",
    engine_used: "direct",
    truncated: true,
  });
  expect(outcome).toHaveProperty("text", expect.stringContaining("The report"));
  expect("text" in outcome && outcome.text).toHaveLength(65);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([404, 410])("stops on definitive HTTP %s", async (status) => {
  direct("gone", status);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await runFetch({ url }, config)).toMatchObject({
    status: "error",
    reason: `http_${status}`,
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("stops on NXDOMAIN including errors wrapped by fetch", async () => {
  guard.mockRejectedValueOnce(
    new Error("fetch failed", {
      cause: Object.assign(new Error("not found"), { code: "ENOTFOUND" }),
    }),
  );
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await runFetch({ url }, config)).toMatchObject({
    status: "error",
    reason: "dns_not_found",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["<div id='root'>Loading</div>", 200, "spa_shell"],
  ["Forbidden", 403, "http_403"],
  ["Rate limited", 429, "http_429"],
  ["<p>Too short</p>", 200, "insufficient_content"],
] as const)(
  "escalates direct %s (%s) to Firecrawl",
  async (body, status, reason) => {
    direct(body, status);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (endpoint: string, init?: RequestInit) => {
        expect(endpoint).toBe("https://api.firecrawl.dev/v2/scrape");
        expect(requestBody(init)).toMatchObject({
          url,
          onlyMainContent: true,
          maxAge: 172_800_000,
          formats: ["markdown"],
        });
        return jsonResponse({ success: true, data: { markdown: article } });
      }),
    );
    expect(await runFetch({ url }, config)).toMatchObject({
      status: "ok",
      engine_used: "firecrawl",
      fallback_trace: [
        { engine: "direct", status: reason },
        { engine: "firecrawl", status: "ok" },
      ],
    });
  },
);

it("falls back to AnySearch Extract in render mode and skips direct HTTP", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.includes("firecrawl")) return jsonResponse({}, 429);
      return mockMcp(init, (name, args) => {
        expect(name).toBe("extract");
        expect(args).toEqual({ url });
        return {
          structuredContent: { content: article, title: "Article", url },
        };
      });
    }),
  );
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    engine_used: "anysearch",
    text: article.trim(),
    title: "Article",
    fallback_trace: [
      { engine: "firecrawl", status: "http_429" },
      { engine: "anysearch", status: "ok" },
    ],
  });
  expect(guard).not.toHaveBeenCalled();
});

it("fast mode stops after the direct tier", async () => {
  direct("<div id='app'>Loading</div>");
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await runFetch({ url, mode: "fast" }, config)).toMatchObject({
    status: "error",
    reason: "spa_shell",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ["Please sign in to continue reading.", 200, url],
  ["Forbidden", 403, "https://example.com/accounts/signin"],
  ["Unauthorized", 401, "https://example.com/auth"],
  ["Please subscribe to read this article.", 200, url],
])("reports an auth wall from %s", async (body, status, target) => {
  direct(body, status, target);
  expect(await runFetch({ url }, keyless)).toMatchObject({
    status: "auth_required",
    reason: "login_wall_detected",
    next_action:
      "Retry with the browser tool (profile=openclaw) using the user's logged-in session.",
  });
});

it.each([
  "<div class='cf-turnstile'>",
  "<div class='g-recaptcha'>",
  "<div class='h-captcha'>",
  "Verify that you are human",
])("stops on a CAPTCHA signal %s", async (body) => {
  direct(body, 403);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await runFetch({ url }, config)).toMatchObject({
    status: "captcha_blocked",
    reason: "captcha_detected",
    next_action:
      "Stop and report the CAPTCHA block to the user; do not attempt to bypass.",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("reports a block found by a rendering backend", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      jsonResponse({ data: { markdown: "Verify you are human" } }),
    ),
  );
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    status: "captcha_blocked",
  });
});

it.each([
  "http://127.0.0.1",
  "http://0x7f000001",
  "http://[::1]",
  "http://10.0.0.1",
  "http://169.254.169.254",
  "http://localhost",
  "http://[fe80::1]",
])("rejects %s before handing it to a backend", async (target) => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await runFetch({ url: target, mode: "render" }, config)).toMatchObject(
    { status: "error", reason: "ssrf_blocked" },
  );
  expect(guard).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("never falls back when the SDK blocks a redirect or DNS resolution", async () => {
  guard.mockRejectedValueOnce(new ssrf.SsrFBlockedError("Blocked redirect"));
  resolveDns.mockRejectedValueOnce(new ssrf.SsrFBlockedError("Blocked DNS"));
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(await runFetch({ url }, config)).toMatchObject({
    reason: "ssrf_blocked",
  });
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    reason: "ssrf_blocked",
  });
  expect(fetch).not.toHaveBeenCalled();
});

it("preserves Tier 1 and Tier 2 deadlines within the 35s chain", async () => {
  const timer = fakeDeadlines();
  guard.mockImplementationOnce(() => new Promise(() => {}));
  vi.stubGlobal(
    "fetch",
    vi.fn(() => new Promise(() => {})),
  );
  const result = runFetch({ url }, config);
  await vi.advanceTimersByTimeAsync(35_000);
  expect(timer.mock.calls.map(([ms]) => ms)).toEqual([
    35_000, 10_000, 20_000, 15_000,
  ]);
  expect(await result).toMatchObject({
    status: "error",
    reason: "timeout",
    fallback_trace: ["direct", "firecrawl", "anysearch"].map((engine) => ({
      engine,
      status: "timeout",
    })),
  });
});

it.each([
  [
    {
      success: false,
      code: "SCRAPE_DNS_RESOLUTION_ERROR",
      error: "Host not found",
    },
    422,
  ],
  [{ success: false, error: { message: "DNS resolution failure" } }, 200],
  [
    {
      success: false,
      data: { metadata: { error: { code: "SCRAPE_DNS_RESOLUTION_ERROR" } } },
    },
    400,
  ],
] as const)(
  "stops after a definitive Firecrawl DNS failure (HTTP %s)",
  async (body, status) => {
    direct("Forbidden", 403);
    const cloud = vi.fn(async () => jsonResponse(body, status));
    vi.stubGlobal("fetch", cloud);
    expect(await runFetch({ url }, config)).toMatchObject({
      status: "error",
      reason: "dns_not_found",
      fallback_trace: [
        { engine: "direct", status: "http_403" },
        { engine: "firecrawl", status: "dns_not_found" },
      ],
    });
    expect(cloud).toHaveBeenCalledTimes(1);
  },
);

it("continues to AnySearch on a temporary DNS outage from Firecrawl", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.includes("firecrawl"))
        return jsonResponse(
          {
            success: false,
            code: "SCRAPE_DNS_RESOLUTION_ERROR",
            error: "Temporary DNS resolution failure: EAI_AGAIN",
          },
          503,
        );
      return mockMcp(init, () => ({
        structuredContent: { content: article, url },
      }));
    }),
  );
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    status: "ok",
    engine_used: "anysearch",
    fallback_trace: [
      { engine: "firecrawl", status: "http_503" },
      { engine: "anysearch", status: "ok" },
    ],
  });
});

it.each([
  "<footer>Sign in to continue or visit the login page.</footer>",
  "<footer><div class='g-recaptcha'>reCAPTCHA</div></footer>",
  "<p>Examples include 'sign in to continue' and 'verify you are human' CAPTCHA prompts.</p>",
])("returns a readable public article that includes %s", async (extra) => {
  direct(html.replace("</body>", extra + "</body>"));
  expect(await runFetch({ url }, keyless)).toMatchObject({
    status: "ok",
    engine_used: "direct",
  });
});

it.each(["firecrawl", "anysearch"] as const)(
  "accepts a readable article from %s that discusses CAPTCHA and login prompts",
  async (engine) => {
    const markdown =
      article +
      " Examples include 'sign in to continue' and 'verify you are human' CAPTCHA prompts.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (endpoint: string, init?: RequestInit) => {
        if (endpoint.includes("firecrawl")) {
          return engine === "firecrawl"
            ? jsonResponse({ data: { markdown } })
            : jsonResponse({}, 503);
        }
        return mockMcp(init, () => ({
          structuredContent: { content: markdown, url },
        }));
      }),
    );
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: markdown,
    });
  },
);
