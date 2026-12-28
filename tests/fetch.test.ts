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
  "<div class='cf-turnstile'>Verify that you are human</div>",
  "<div class='g-recaptcha'>Verify that you are human</div>",
  "<div class='h-captcha'>Verify that you are human</div>",
  "Verify that you are human",
])("stops on an explicit CAPTCHA instruction %s", async (body) => {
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

const wallCases = [
  {
    status: "auth_required",
    reason: "login_wall_detected",
    heading: "Sign in to continue",
    controls:
      "<form><input type='password' name='password'><button>Sign in</button></form>",
    boilerplate:
      "Your account uses single sign-on and requires cookies to remember your browser session. Your credentials are managed by your organization. ".repeat(
        5,
      ),
  },
  {
    status: "captcha_blocked",
    reason: "captcha_detected",
    heading: "Verify you are human",
    controls: "<div id='cf-chl-widget'>Checking your browser.</div>",
    boilerplate:
      "Cloudflare is reviewing the security of your connection before proceeding. Enable JavaScript and cookies so your browser can complete this verification. ".repeat(
        5,
      ),
  },
] as const;

it.each(wallCases)(
  "stops on a long direct HTTP 200 $status page",
  async ({ status, reason, heading, controls, boilerplate }) => {
    direct(
      `<html><head><title>${heading}</title></head><body><main><h1>${heading}</h1><p>${boilerplate}</p>${controls}</main></body></html>`,
    );
    const cloud = vi.fn();
    vi.stubGlobal("fetch", cloud);
    expect(await runFetch({ url }, config)).toMatchObject({
      status,
      reason,
      fallback_trace: [{ engine: "direct", status: reason }],
    });
    expect(cloud).not.toHaveBeenCalled();
  },
);

it.each(
  (["firecrawl", "anysearch"] as const).flatMap((engine) =>
    wallCases.map((wall) => ({ engine, ...wall })),
  ),
)(
  "stops on a long HTTP 200 $status page from $engine",
  async ({ engine, status, reason, heading, boilerplate }) => {
    const content =
      engine === "firecrawl"
        ? `# ${heading}\n\n${boilerplate}`
        : `${heading}. ${boilerplate}`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (endpoint: string, init?: RequestInit) => {
        if (endpoint.includes("firecrawl")) {
          return engine === "firecrawl"
            ? jsonResponse({ data: { markdown: content } })
            : jsonResponse({}, 503);
        }
        return mockMcp(init, () => ({ structuredContent: { content, url } }));
      }),
    );
    const output = await runFetch({ url, mode: "render" }, config);
    expect(output).toMatchObject({ status, reason });
    expect(output.fallback_trace.at(-1)).toEqual({ engine, status: reason });
  },
);

it("keeps an article with a separate login form and challenge widget in the footer", async () => {
  const footer =
    "<footer><form><input type='password'><button>Sign in to continue</button></form><div id='cf-chl-widget'>Verify you are human</div></footer>";
  direct(html.replace("</body>", footer + "</body>"));
  expect(await runFetch({ url }, keyless)).toMatchObject({
    status: "ok",
    engine_used: "direct",
  });
});

const extractors = ["firecrawl", "anysearch"] as const;

function mockExtractor(
  engine: (typeof extractors)[number],
  content: string,
  title?: string,
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.includes("firecrawl")) {
        return engine === "firecrawl"
          ? jsonResponse({ data: { markdown: content, metadata: { title } } })
          : jsonResponse({}, 503);
      }
      return mockMcp(init, () => ({
        structuredContent: { content, title, url },
      }));
    }),
  );
}

it.each(
  extractors.flatMap((engine) =>
    [
      "Sign in",
      "Login",
      "Verify you are human",
      "Just a moment | Cloudflare",
    ].map((title) => ({ engine, title })),
  ),
)(
  "keeps independent prose from $engine despite the heading $title",
  async ({ engine, title }) => {
    const content = [
      `# ${title}`,
      "The researchers published two sets of measurements. They compared the results across four regions and recorded the differences in an open dataset.",
      "An independent team repeated the work under different conditions. It found the same pattern and documented the procedure in a journal supplement.",
      "The archived results include estimates for each observation. They also include a log of instruments and a record of the calibration schedule.",
    ].join("\n\n");
    mockExtractor(engine, content, title);
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: content,
    });
  },
);

it.each(
  extractors.flatMap((engine) =>
    [
      {
        status: "auth_required",
        reason: "login_wall_detected",
        content: [
          "This service keeps your settings synchronized across authorized devices. Your account preferences determine where you can access information.",
          "You must be signed in to access this area. Authenticate with your organization and provide your credentials through its single sign-on provider.",
          "Cookies are required for secure login and to remember this device. Consult your organization's privacy policy for details about your browser session.",
        ],
      },
      {
        status: "captcha_blocked",
        reason: "captcha_detected",
        content: [
          "Your connection is being reviewed before the requested information can be displayed. Your browser will take a moment to load the next screen.",
          "Please confirm that you are not a robot and complete the browser challenge. The result will be used to approve your request.",
          "Enable JavaScript and cookies to continue. This security verification is required before the browser can proceed to the destination.",
        ],
      },
    ].map((wall) => ({ engine, ...wall })),
  ),
)(
  "recognizes a prose-only $status page from $engine",
  async ({ engine, status, reason, content }) => {
    mockExtractor(engine, content.join("\n\n"));
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status,
      reason,
    });
  },
);

it("does not combine a closed form with a standalone password input and a second form", async () => {
  direct(
    "<html><head><title>Demo</title></head><body><form action='/search'></form><input type='password'><form action='/feedback'></form></body></html>",
  );
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "error",
    reason: "insufficient_content",
  });
});

it.each(["/accounts/signin?step=1", "signin"])(
  "checks the login action %s within its own form",
  async (action) => {
    direct(
      `<html><body><form action="${action}"><input type="email"></form></body></html>`,
    );
    expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
      status: "auth_required",
      reason: "login_wall_detected",
    });
  },
);

it("finishes bounded form scanning on hundreds of kilobytes of HTML", async () => {
  const noise = "<form><input type='search'></form>".repeat(12_000);
  // A non-200 response exercises the scanner without running article extraction.
  direct(`<html><body>${noise}</body></html>`, 403);
  const start = performance.now();
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "error",
    reason: "http_403",
  });
  expect(performance.now() - start).toBeLessThan(1500);
  direct(
    `<html><body>İ<form action="/signin"><input type="password"></form>${noise}</body></html>`,
    403,
  );
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "auth_required",
  });
});

const mixedEngines = ["direct", ...extractors] as const;

function mixedPage(
  engine: (typeof mixedEngines)[number],
  title: string,
  paragraphs: string[],
) {
  if (engine === "direct") {
    direct(
      `<html><head><title>${title}</title></head><body><article><h1>${title}</h1>${paragraphs.map((part) => `<p>${part}</p>`).join("")}</article></body></html>`,
    );
  } else {
    mockExtractor(engine, [`# ${title}`, ...paragraphs].join("\n\n"), title);
  }
}

it.each(mixedEngines)(
  "keeps a legitimate account security guide from %s",
  async (engine) => {
    mixedPage(engine, "Cloudflare login, SSO and password settings", [
      "Single sign-on providers can send an account identifier to a service. This guide explains how the SSO integration works and why password resets are managed at the identity provider.",
      "To configure Cloudflare for an organization, open the account settings and select an SSO provider. Enter your password in the identity provider's admin console, then review the available CAPTCHA options.",
      "Enable security verification for administrators and record recovery keys in the account settings. Teams can test whether a password reset affects login by comparing the user activity log before and after the change.",
    ]);
    expect(
      await runFetch(
        { url, mode: engine === "direct" ? "fast" : "render" },
        config,
      ),
    ).toMatchObject({
      engine_used: engine,
      status: "ok",
      text: expect.stringContaining("SSO"),
    });
  },
);

it.each(
  mixedEngines.flatMap((engine) =>
    (
      [
        {
          status: "auth_required",
          title: "Access to this account",
          prompt: "Sign in to continue viewing this page.",
          explanation:
            "Your account has been restricted to protect your organization. You can email the site owner to discuss why the request was restricted. Contact your administrator or organization to request access with the corresponding account.",
        },
        {
          status: "captcha_blocked",
          title: "Cloudflare security",
          prompt: "Enable JavaScript and cookies to continue.",
          explanation:
            "This website uses a security service to protect itself from automated requests. The action you just performed triggered its security check. You can email the site owner with details and the Cloudflare Ray ID.",
        },
      ] as const
    ).map((wall) => ({ engine, ...wall })),
  ),
)(
  "recognizes a long explanatory $status page from $engine",
  async ({ engine, status, title, prompt, explanation }) => {
    mixedPage(engine, title, [
      prompt,
      "Why am I seeing this?",
      explanation,
      explanation,
      "Cloudflare Ray ID: abc123",
    ]);
    expect(
      await runFetch(
        { url, mode: engine === "direct" ? "fast" : "render" },
        config,
      ),
    ).toMatchObject({ status });
  },
);

it("keeps falling back when direct access signals are ambiguous", async () => {
  direct(
    "<html><head><title>Login and security</title></head><body><p>CAPTCHA, passwords and SSO for this account.</p></body></html>",
  );
  mockExtractor("firecrawl", article);
  expect(await runFetch({ url }, config)).toMatchObject({
    status: "ok",
    engine_used: "firecrawl",
  });
});

const loginForm = '<form action="/signin"><input type="password"></form>';

it.each([
  [
    "template",
    `<template><template>${loginForm}</template>${loginForm}</template>`,
  ],
  ["code", `<code>${loginForm}</code>`],
  ["pre", `<pre><code>${loginForm}</code></pre>`],
  ["comment", `<!-- ${loginForm} -->`],
  ["script", `<script>const sample = '${loginForm}';</script>`],
  ["style", `<style>/* ${loginForm} */</style>`],
  ["textarea", `<textarea>${loginForm}</textarea>`],
  ["noscript", `<noscript>${loginForm}</noscript>`],
])("ignores a sample login form inside %s", async (_kind, sample) => {
  direct(`<html><body>${sample}</body></html>`, 403);
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "error",
    reason: "http_403",
  });
});

it.each([
  '<form action="/account/settings"><input type="email" name="username"></form>',
  '<form action="/account"><input name="login"><input type="email"></form>',
  '<form action="/signin"><input type="search" name="query"></form>',
  '<form role="search" action="/signin"><input type="email"></form>',
  '<form action="/profile"><input type="password" autocomplete="new-password"></form>',
])("leaves an ordinary active form alone (%s)", async (form) => {
  direct(`<html><body>${form}</body></html>`, 403);
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "error",
    reason: "http_403",
  });
});

it("detects the active login form after an inert example", async () => {
  direct(
    `<html><body><template>${loginForm}</template>${loginForm}</body></html>`,
    403,
  );
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "auth_required",
  });
});

it("does not count a CAPTCHA widget inside an inert HTML example", async () => {
  direct("<template><div class='cf-turnstile'></div></template>", 403);
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "error",
    reason: "http_403",
  });
});

it("falls back after conflicting access instructions on a short direct response", async () => {
  direct(
    "<html><body><main><p>Sign in to continue viewing this page.</p><p>Verify you are human.</p></main></body></html>",
  );
  mockExtractor("firecrawl", article);
  expect(await runFetch({ url }, config)).toMatchObject({
    status: "ok",
    engine_used: "firecrawl",
  });
});

it("recognizes a visible authentication directive in a direct HTML 403", async () => {
  direct(
    "<html><main><h1>Sign in to continue viewing this page</h1></main></html>",
    403,
  );
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "auth_required",
  });
});

it("falls through direct and Firecrawl unresolved responses to readable AnySearch content", async () => {
  const uncertain =
    "Sign in to continue viewing this page.\n\nVerify you are human.";
  direct(
    `<html><body><main><p>${uncertain.replace("\n\n", "</p><p>")}</p></main></body></html>`,
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.includes("firecrawl"))
        return jsonResponse({ data: { markdown: uncertain } });
      return mockMcp(init, () => ({
        structuredContent: { content: article, url },
      }));
    }),
  );
  expect(await runFetch({ url }, config)).toMatchObject({
    status: "ok",
    engine_used: "anysearch",
    fallback_trace: [
      { engine: "direct", status: "unresolved_wall" },
      { engine: "firecrawl", status: "unresolved_wall" },
      { engine: "anysearch", status: "ok" },
    ],
  });
});

it("reports an unresolved tier failure when the last extractor returns an ambiguous shell", async () => {
  const uncertain = "# Just a moment";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.includes("firecrawl"))
        return jsonResponse({ data: { markdown: uncertain } });
      return mockMcp(init, () => ({
        structuredContent: { content: uncertain, url },
      }));
    }),
  );
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    status: "error",
    reason: "unresolved_wall",
    fallback_trace: [
      { engine: "firecrawl", status: "unresolved_wall" },
      { engine: "anysearch", status: "unresolved_wall" },
    ],
  });
});

it.each(["direct", "firecrawl", "anysearch"] as const)(
  "recognizes a real HTTP 200 challenge shell from %s",
  async (engine) => {
    const challengeHtml =
      '<html><head><title>Just a moment</title><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></head><body><div id="cf-chl-widget-123">Please wait.</div></body></html>';
    const extracted =
      "# Just a moment\n\nPlease wait.\n\nCloudflare Ray ID: abcd1234";
    if (engine === "direct") direct(challengeHtml);
    else mockExtractor(engine, extracted);
    expect(
      await runFetch(
        { url, mode: engine === "direct" ? "fast" : "render" },
        config,
      ),
    ).toMatchObject({
      status: "captcha_blocked",
      reason: "captcha_detected",
      fallback_trace: expect.arrayContaining([
        { engine, status: "captcha_detected" },
      ]),
    });
  },
);

it.each(extractors)(
  "detects a raw HTML challenge shell returned by %s",
  async (engine) => {
    mockExtractor(
      engine,
      "<html><head><title>Just a moment</title></head><body><script>window._cf_chl_opt = {};</script><p>Please wait.</p></body></html>",
    );
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "captcha_blocked",
    });
  },
);

it.each([
  [
    '<form id="Login-Form"></form><input type="password" form="Login-Form">',
    "auth_required",
  ],
  [
    '<input type="password" form="login-form"><form id="login-form"></form>',
    "auth_required",
  ],
  [
    '<form id="outer" action="/signin"><input type="password" form="other-form"></form><form id="other-form" action="/account/settings"></form>',
    "error",
  ],
  [
    '<form id="outer"><input type="password" form="missing-form"></form>',
    "error",
  ],
  [
    '<form id="Login-Form"><input type="password" form="login-form"></form>',
    "error",
  ],
  ['<form id="login-form"><input type="password" form=""></form>', "error"],
  [
    '<template><form id="login-form"></form></template><input type="password" form="login-form">',
    "error",
  ],
  [
    '<div id="login-form"></div><form id="login-form"></form><input type="password" form="login-form">',
    "error",
  ],
  [
    '<form id="login&#45;form"></form><input type="password" form="login-form">',
    "auth_required",
  ],
  [
    '<button form="login" formaction="/signin">Continue</button><form id="login"><input type="email"></form>',
    "auth_required",
  ],
  [
    '<form id="outer"><input type="email"><button form="missing" formaction="/signin">Continue</button></form>',
    "error",
  ],
])("resolves explicit form ownership in %s", async (markup, status) => {
  direct(`<html><body>${markup}</body></html>`, 403);
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status,
    reason: status === "auth_required" ? "login_wall_detected" : "http_403",
  });
});

it("checks a challenge script within the scan budget even when its end tag is absent", async () => {
  direct(
    "<html><head><title>Just a moment</title><script>window._cf_chl_opt = {};",
    200,
  );
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "captcha_blocked",
  });
});

const shellExample =
  '<div id="cf-chl-example" class="cf-turnstile"><script src="/cdn-cgi/challenge-platform/example.js"></script><p>Verify you are human.</p></div>';

const inertExamples = [
  ["code", `<code>${shellExample}</code>`],
  ["pre", `<pre>${shellExample}</pre>`],
  ["template", `<template>${shellExample}</template>`],
  ["comment", `<!-- ${shellExample} -->`],
  ["textarea", `<textarea>${shellExample}</textarea>`],
  ["style", `<style>/* ${shellExample} */</style>`],
] as const;

it.each(inertExamples)(
  "keeps substantive prose with an inert %s challenge example",
  async (_kind, example) => {
    direct(
      `<html><head><title>Challenge integration</title></head><body><article><p>${article}</p>${example}</article></body></html>`,
    );
    expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
      status: "ok",
      engine_used: "direct",
    });
  },
);

it.each(inertExamples)(
  "does not use an inert %s challenge example to corroborate a live waiting heading",
  async (_kind, example) => {
    direct(
      `<html><head><title>Just a moment</title></head><body><h1>Just a moment</h1>${example}</body></html>`,
    );
    mockExtractor("firecrawl", article);
    expect(await runFetch({ url }, config)).toMatchObject({
      status: "ok",
      engine_used: "firecrawl",
      fallback_trace: [
        { engine: "direct", status: "unresolved_wall" },
        { engine: "firecrawl", status: "ok" },
      ],
    });
  },
);

it.each([
  ["plain label", "Turnstile", 200],
  ["bare widget", '<div class="g-recaptcha"></div>', 403],
  ["shell marker", '<div id="cf-chl-placeholder"></div>', 200],
  ["inline runtime", "<script>window._cf_chl_opt = {};</script>", 200],
  ["provider identifier", "Cloudflare Ray ID: abcd1234", 200],
] as const)(
  "continues fallback on a lone %s",
  async (_kind, content, status) => {
    direct(`<html><body>${content}</body></html>`, status);
    mockExtractor("firecrawl", article);
    expect(await runFetch({ url }, config)).toMatchObject({
      status: "ok",
      engine_used: "firecrawl",
      fallback_trace: [
        { engine: "direct", status: "unresolved_wall" },
        { engine: "firecrawl", status: "ok" },
      ],
    });
  },
);

it.each(extractors)(
  "keeps %s Markdown challenge examples out of the gate evidence",
  async (engine) => {
    const example = [
      "~~~html",
      shellExample,
      "",
      "Verify you are human.",
      "~~~",
    ].join("\n");
    mockExtractor(
      engine,
      `# Challenge integration\n\n${article}\n\n${example}`,
    );
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
    });
  },
);

it("allows the last extractor to recover from an isolated Firecrawl challenge marker", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.includes("firecrawl"))
        return jsonResponse({
          data: { markdown: '<div id="cf-chl-placeholder"></div>' },
        });
      return mockMcp(init, () => ({
        structuredContent: { content: article, url },
      }));
    }),
  );
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    status: "ok",
    engine_used: "anysearch",
    fallback_trace: [
      { engine: "firecrawl", status: "unresolved_wall" },
      { engine: "anysearch", status: "ok" },
    ],
  });
});

const exampleProse =
  "This sample documents a process and lists the observations from an experiment. ".repeat(
    8,
  );

const markdownExamples = [
  [
    "backtick fence",
    ["```text", exampleProse, "", exampleProse, "```"].join("\n"),
  ],
  [
    "tilde fence",
    ["~~~text", exampleProse, "", exampleProse, "~~~"].join("\n"),
  ],
  [
    "multiline inline span",
    ["``" + exampleProse, "`inner` " + exampleProse + "``"].join("\n"),
  ],
  ["quoted example", `> ${exampleProse}\n> ${exampleProse}`],
  ["lazy quote continuation", `> ${exampleProse}\n${exampleProse}`],
] as const;

it.each(
  extractors.flatMap((engine) =>
    markdownExamples.map(([kind, example]) => ({ engine, kind, example })),
  ),
)(
  "does not count $kind in a challenge returned by $engine",
  async ({ engine, example }) => {
    mockExtractor(engine, `Verify you are human.\n\n${example}`);
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "captcha_blocked",
      reason: "captcha_detected",
    });
  },
);

it.each(
  extractors.flatMap((engine) =>
    ["```", "~~~"].map((fence) => ({ engine, fence })),
  ),
)(
  "keeps $engine article prose beside a $fence challenge example",
  async ({ engine, fence }) => {
    mockExtractor(
      engine,
      `${article}\n\n${fence}html\n${shellExample}\n\nVerify you are human.\n${fence}`,
    );
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
    });
  },
);

it.each(["direct", ...extractors] as const)(
  "excludes long JSON-LD data from challenge prose scoring for %s",
  async (engine) => {
    const page = `<html><body><h1>Verify you are human</h1><script type="application/ld+json">${JSON.stringify({ description: exampleProse })}</script></body></html>`;
    if (engine === "direct") direct(page);
    else mockExtractor(engine, page);
    expect(
      await runFetch(
        { url, mode: engine === "direct" ? "fast" : "render" },
        config,
      ),
    ).toMatchObject({
      status: "captcha_blocked",
      reason: "captcha_detected",
    });
  },
);

it.each(["direct", ...extractors] as const)(
  "keeps %s article prose beside challenge markers in a JSON data script",
  async (engine) => {
    const page = `<html><head><title>Challenge guide</title></head><body><article><p>${article}</p><script type="application/json">${JSON.stringify({ example: "window._cf_chl_opt = {};" })}</script></article></body></html>`;
    if (engine === "direct") direct(page);
    else mockExtractor(engine, page);
    expect(
      await runFetch(
        { url, mode: engine === "direct" ? "fast" : "render" },
        config,
      ),
    ).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: expect.stringContaining("The report"),
    });
  },
);

it.each([
  "application/json",
  "application/ld+json",
  "text/template",
  "text/plain",
  "text/javascript; charset=utf-8",
])(
  "does not use %s data scripts to corroborate a waiting heading",
  async (type) => {
    direct(
      `<html><head><title>Just a moment</title><script type="${type}" src="/cdn-cgi/challenge-platform/example.js">window._cf_chl_opt = {};</script></head><body>Please wait.</body></html>`,
    );
    mockExtractor("firecrawl", article);
    expect(await runFetch({ url }, config)).toMatchObject({
      status: "ok",
      engine_used: "firecrawl",
      fallback_trace: [
        { engine: "direct", status: "unresolved_wall" },
        { engine: "firecrawl", status: "ok" },
      ],
    });
  },
);

it.each(["text/javascript", "application/javascript", "module"])(
  "uses executable %s challenge scripts with corroborating page context",
  async (type) => {
    direct(
      `<html><head><title>Just a moment</title><script type="${type}">window._cf_chl_opt = {};</script></head><body>Please wait.</body></html>`,
    );
    expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
      status: "captcha_blocked",
    });
  },
);

const captchaTitles = [
  {
    title: "Verify you are human",
    status: "captcha_blocked",
    reason: "captcha_detected",
  },
  {
    title: "Attention Required! | Cloudflare",
    status: "error",
    reason: "unresolved_wall",
  },
  {
    title: "Complete the CAPTCHA",
    status: "captcha_blocked",
    reason: "captcha_detected",
  },
  {
    title: "Are you a robot?",
    status: "captcha_blocked",
    reason: "captcha_detected",
  },
  {
    title: "Human verification required",
    status: "captcha_blocked",
    reason: "captcha_detected",
  },
  { title: "Just a moment...", status: "error", reason: "unresolved_wall" },
] as const;

it.each(
  extractors.flatMap((engine) =>
    captchaTitles.map((entry) => ({ engine, ...entry })),
  ),
)(
  "does not return thin $engine content as ok when only its title says $title",
  async ({ engine, title, status, reason }) => {
    mockExtractor(engine, "Please wait.", title);
    const result = await runFetch({ url, mode: "render" }, config);
    expect(result).toMatchObject({ status, reason });
    expect(result.fallback_trace).toContainEqual({ engine, status: reason });
  },
);

it.each(
  extractors.flatMap((engine) =>
    captchaTitles.map(({ title }) => ({ engine, title })),
  ),
)(
  "keeps genuine $engine prose despite metadata title $title",
  async ({ engine, title }) => {
    mockExtractor(engine, article, title);
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: expect.stringContaining("The report"),
    });
  },
);

it.each(extractors)(
  "retains conflicting gate protection for %s CAPTCHA metadata",
  async (engine) => {
    mockExtractor(
      engine,
      "Sign in to continue viewing this page.",
      "Verify you are human",
    );
    const result = await runFetch({ url, mode: "render" }, config);
    expect(result.status).toBe("error");
    expect(result.fallback_trace).toContainEqual({
      engine,
      status: "unresolved_wall",
    });
  },
);

it.each(extractors)(
  "retains $engine prose after JSON script data containing a fence opener",
  async (engine) => {
    const content = [
      '<script type="application/json">',
      '{ "sample": "`" }',
      "```",
      "</script>",
      "",
      article.trim(),
    ].join("\n");
    mockExtractor(engine, content, "Verify you are human");
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: expect.stringContaining(article.trim()),
    });
  },
);

it.each(extractors)(
  "removes a double-backtick challenge example from $engine without discarding surrounding prose",
  async (engine) => {
    const start = "The experimental results are available online.";
    const end = "Additional information appears in the appendix.";
    const content = `${start} \`\`captcha \` and <script>window._cf_chl_opt = {};</script>\`\` ${end}`;
    mockExtractor(engine, content);
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: expect.stringContaining(start),
    });
    const thinGate = `Verify you are human.\n\n\`\`${exampleProse}\`\``;
    mockExtractor(engine, thinGate);
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "captcha_blocked",
    });
  },
);

it.each([
  [
    "longer closing backtick fence",
    "````text",
    ["```", "~~~~", "`````"],
    article.trim(),
    "ok",
  ],
  [
    "longer closing tilde fence",
    "~~~~text",
    ["~~~", "`````", "~~~~~"],
    article.trim(),
    "ok",
  ],
  [
    "unclosed backtick fence",
    "````text",
    ["```", "~~~~"],
    "",
    "captcha_blocked",
  ],
  ["unclosed tilde fence", "~~~~text", ["~~~", "`````"], "", "captcha_blocked"],
] as const)("respects a %s", async (_kind, open, delimiters, tail, status) => {
  const content = [
    "Verify you are human.",
    "",
    open,
    ...delimiters.flatMap((delimiter) => [exampleProse, delimiter]),
    "",
    tail,
  ].join("\n");
  mockExtractor("firecrawl", content);
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    status,
  });
});

it("preserves prose after an unmatched backtick run", async () => {
  const content = `The report begins with \`\`\`a literal delimiter. ${article}`;
  mockExtractor("firecrawl", content, "Verify you are human");
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    status: "ok",
    engine_used: "firecrawl",
    text: content.trim(),
  });
});

it("scores extracted article prose beyond the bounded direct markup scan", async () => {
  const assets = "/* generated stylesheet */\n".repeat(12_000);
  const content = `<html><head><title>Verify you are human</title><style>${assets}</style></head><body><article><h1>Field report</h1><p>${article}</p><pre>Verify you are human.</pre></article></body></html>`;
  expect(assets.length).toBeGreaterThan(200 * 1024);
  direct(content);
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "ok",
    engine_used: "direct",
    text: expect.stringContaining("The report"),
  });
});

it("falls back from a Cloudflare-branded waiting title in the absence of corroboration", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (endpoint: string, init?: RequestInit) => {
      if (endpoint.includes("firecrawl"))
        return jsonResponse({
          data: {
            markdown: "Please wait.",
            metadata: { title: "Attention Required! | Cloudflare" },
          },
        });
      return mockMcp(init, () => ({
        structuredContent: { content: article, url },
      }));
    }),
  );
  expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
    status: "ok",
    engine_used: "anysearch",
    fallback_trace: [
      { engine: "firecrawl", status: "unresolved_wall" },
      { engine: "anysearch", status: "ok" },
    ],
  });
});

it.each(extractors)(
  "isolates backticks in valid %s JSON data from an unmatched outer backtick",
  async (engine) => {
    const data = JSON.stringify({ example: "`" });
    mockExtractor(
      engine,
      `<script type="application/json">${data}</script> ${article} \``,
      "Verify you are human",
    );
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
    });
  },
);

const separatedScriptExamples = [
  {
    syntax: "fenced",
    first: '```html\n<script type="application/json">\n```',
    second: "~~~html\n</script>\n~~~",
  },
  {
    syntax: "inline",
    first: 'First, the example uses ``<script type="application/json">``.',
    second: "Later, the example shows ``</script>``.",
  },
  {
    syntax: "multiline inline",
    first: 'First, the example uses ``\n<script type="application/json">\n``.',
    second: "Later, the example shows ``\n</script>\n``.",
  },
] as const;

it.each(
  extractors.flatMap((engine) =>
    separatedScriptExamples.map((example) => ({ engine, ...example })),
  ),
)(
  "keeps $engine prose between two $syntax script-tag examples",
  async ({ engine, first, second }) => {
    const content = `${first}\n\n${article.trim()}\n\n${second}`;
    mockExtractor(engine, content, "Just a moment...");
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: content,
    });
  },
);

it.each(extractors)(
  "honors the inert HTML region before a Markdown fence in %s output",
  async (engine) => {
    const content = [
      '<script type="application/json">',
      "```html",
      '<div id="cf-chl-widget">Verify you are human</div>',
      "</script>",
      "",
      article.trim(),
    ].join("\n");
    mockExtractor(engine, content, "Just a moment...");
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: content,
    });
  },
);

it("counts indented HTML article prose beside a weak challenge heading", async () => {
  const paragraphs = article.trim().split(/(?<=\.)\s+/);
  direct(
    [
      "<html>",
      "  <head><title>Just a moment...</title></head>",
      "  <body>",
      "    <main>",
      "      <article>",
      ...paragraphs.flatMap((paragraph) => [
        "        <p>",
        `          ${paragraph}`,
        "        </p>",
      ]),
      "      </article>",
      "    </main>",
      "  </body>",
      "</html>",
    ].join("\n"),
  );
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "ok",
    engine_used: "direct",
    text: expect.stringContaining(paragraphs[0]),
  });
});

it("preserves backticks inside ordinary HTML prose", async () => {
  const text = `\`\`\`${article.trim()}\`\`\`.`;
  direct(
    `<html><head><title>Just a moment...</title></head><body><article><p>${text}</p></article></body></html>`,
  );
  expect(await runFetch({ url, mode: "fast" }, keyless)).toMatchObject({
    status: "ok",
    engine_used: "direct",
    text: expect.stringContaining(text),
  });
});

const remoteHtmlAssets = "/* generated stylesheet */\n".repeat(12_000);

it.each(extractors)(
  "scores %s HTML prose beyond the structural prefix",
  async (engine) => {
    const content = `<!doctype html><html><head><title>Just a moment...</title><style>${remoteHtmlAssets}</style></head><body><article><h1>Field report</h1><p>${article}</p></article></body></html>`;
    expect(remoteHtmlAssets.length).toBeGreaterThan(200 * 1024);
    mockExtractor(engine, content, "Just a moment...");
    expect(
      await runFetch({ url, mode: "render", maxChars: content.length }, config),
    ).toMatchObject({
      status: "ok",
      engine_used: engine,
      text: expect.stringContaining(article.trim()),
    });
  },
);

it.each(extractors)(
  "does not take %s structural challenge evidence beyond the prefix",
  async (engine) => {
    const content = `<html><head><title>Just a moment...</title><style>${remoteHtmlAssets}</style></head><body><div id="cf-chl-widget">Please wait.</div><script src="/cdn-cgi/challenge-platform/example.js"></script></body></html>`;
    mockExtractor(engine, content, "Just a moment...");
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "error",
      reason: "unresolved_wall",
      fallback_trace: expect.arrayContaining([
        { engine, status: "unresolved_wall" },
      ]),
    });
  },
);

const listedWalls = [
  {
    type: "authentication",
    status: "auth_required",
    reason: "login_wall_detected",
    lines: [
      "- Sign in to continue viewing this page.",
      "* Your account uses single sign-on and requires cookies to remember your browser session.",
      "+ Your credentials are managed by your organization through its identity provider.",
      "1. Contact your administrator to request access with the corresponding account.",
      "2) You can email the site owner to ask why the request was restricted.",
    ],
  },
  {
    type: "CAPTCHA",
    status: "captcha_blocked",
    reason: "captcha_detected",
    lines: [
      "1. Verify you are human.",
      "2) Enable JavaScript and cookies to continue.",
      "+ Cloudflare is reviewing the security of your connection before proceeding.",
      "* This website uses a security service to protect itself from automated requests.",
      "- The action you just performed triggered the security check for your browser session.",
    ],
  },
] as const;

it.each(
  extractors.flatMap((engine) =>
    listedWalls.map((wall) => ({ engine, ...wall })),
  ),
)(
  "detects $type wall guidance formatted as a list by $engine",
  async ({ engine, status, reason, lines }) => {
    const content = lines.join("\n");
    expect(content.length).toBeGreaterThan(200);
    mockExtractor(engine, content);
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status,
      reason,
      fallback_trace: expect.arrayContaining([{ engine, status: reason }]),
    });
  },
);

const remoteWhitespace = "\n".repeat(100_000) + " \t".repeat(240_000);

const whitespaceWalls = [
  {
    kind: "thin whitespace shell",
    title: "Just a moment...",
    body: `<main>${remoteWhitespace}Please wait.</main>`,
    status: "error",
    reason: "unresolved_wall",
  },
  {
    kind: "blank lines without a shell",
    title: "Index",
    body: `<main>${remoteWhitespace}No entries.</main>`,
    status: "ok",
    reason: undefined,
  },
  {
    kind: "spaced login instruction",
    title: "Customer portal",
    body: `<main>${remoteWhitespace}<p>Sign${" ".repeat(100_000)}in to continue viewing this page.</p></main>`,
    status: "auth_required",
    reason: "login_wall_detected",
  },
  {
    kind: "active challenge with padded heading",
    title: "",
    body: `<main><div class="cf-turnstile"></div>${remoteWhitespace}<h1>Just a moment!${" ".repeat(100_000)}| Cloudflare</h1></main>`,
    status: "captcha_blocked",
    reason: "captcha_detected",
  },
] as const;

it.each(
  extractors.flatMap((engine) =>
    whitespaceWalls.map((sample) => ({ engine, ...sample })),
  ),
)(
  "classifies $kind from $engine without rescanning whitespace",
  async ({ engine, body, title, status, reason }) => {
    const markup = `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
    mockExtractor(engine, markup, title);
    const start = performance.now();
    const result = await runFetch({ url, mode: "render" }, config);
    expect(performance.now() - start).toBeLessThan(750);
    expect(result).toMatchObject(reason ? { status, reason } : { status });
    expect(result.fallback_trace).toContainEqual({
      engine,
      status: reason ?? "ok",
    });
  },
);

const multilineWaitingTitles = [
  "Example\nJust a moment...",
  "Just a moment...\nCloudflare",
] as const;

it.each(
  extractors.flatMap((engine) =>
    multilineWaitingTitles.map((title) => ({ engine, title })),
  ),
)(
  "recognizes a waiting heading in a multiline title from $engine ($title)",
  async ({ engine, title }) => {
    mockExtractor(engine, "Please wait.", title);
    const result = await runFetch({ url, mode: "render" }, config);
    expect(result).toMatchObject({
      status: "error",
      reason: "unresolved_wall",
    });
    expect(result.fallback_trace).toContainEqual({
      engine,
      status: "unresolved_wall",
    });
  },
);

it.each(
  extractors.flatMap((engine) =>
    [
      { format: "wrapped colon", label: "Cloudflare Ray ID\n: cf123abc" },
      { format: "wrapped value", label: "Cloudflare Ray ID\n:\ncf123abc" },
      {
        format: "bold label",
        label: "**Cloudflare Ray ID:** 90f3a12b4c5d6e7f",
      },
    ].map((sample) => ({ engine, ...sample })),
  ),
)(
  "recognizes a Ray ID with $format as corroborating shell evidence from $engine",
  async ({ engine, label }) => {
    mockExtractor(engine, `Please wait.\n\n${label}`, "Just a moment...");
    expect(await runFetch({ url, mode: "render" }, config)).toMatchObject({
      status: "captcha_blocked",
      reason: "captcha_detected",
      fallback_trace: expect.arrayContaining([
        { engine, status: "captcha_detected" },
      ]),
    });
  },
);
