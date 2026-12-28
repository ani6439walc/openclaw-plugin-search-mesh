import { afterEach, expect, it, vi } from "vitest";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import {
  fetchWithSsrFGuard,
  SsrFBlockedError,
} from "openclaw/plugin-sdk/ssrf-runtime";
import entry from "../index.js";
import { settings } from "../src/shared.js";

afterEach(() => vi.unstubAllEnvs());

it("registers credential-optional SDK providers and two independent tool schemas", () => {
  const api = {
    config: {},
    registerTool: vi.fn(),
    registerWebFetchProvider: vi.fn(),
    registerWebSearchProvider: vi.fn(),
  };
  entry.register(api as unknown as OpenClawPluginApi);
  expect(api.registerWebSearchProvider).toHaveBeenCalledWith(
    expect.objectContaining({ id: "web-router", requiresCredential: false }),
  );
  expect(api.registerWebFetchProvider).toHaveBeenCalledWith(
    expect.objectContaining({ id: "web-router", requiresCredential: false }),
  );
  expect(api.registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
    "web_router_search",
    "web_router_fetch",
  ]);
  expect(
    api.registerTool.mock.calls[0][0].parameters.properties.mode.anyOf,
  ).toHaveLength(6);
  expect(
    api.registerTool.mock.calls[1][0].parameters.properties.mode.anyOf,
  ).toHaveLength(3);
});

it("honors limited registration modes and web tool enable flags", () => {
  const api = {
    config: { tools: { web: { fetch: { enabled: false } } } },
    registrationMode: "tool-discovery",
    registerTool: vi.fn(),
    registerWebSearchProvider: vi.fn(),
    registerWebFetchProvider: vi.fn(),
  };
  entry.register(api as unknown as OpenClawPluginApi);
  expect(api.registerTool.mock.calls.map(([tool]) => tool.name)).toEqual([
    "web_router_search",
  ]);
  expect(api.registerWebSearchProvider).toHaveBeenCalledTimes(1);
  expect(api.registerWebFetchProvider).toHaveBeenCalledTimes(1);
});

it("resolves OpenClaw env SecretRefs before falling back to the backend env key", async () => {
  vi.stubEnv("GEMINI_API_KEY", "fake-env-fallback");
  vi.stubEnv("WEB_ROUTER_TEST_REF", "fake-ref-value");
  const cfg = settings({
    plugins: {
      entries: {
        "web-router": {
          config: {
            geminiApiKey: {
              source: "env",
              provider: "default",
              id: "WEB_ROUTER_TEST_REF",
            },
          },
        },
      },
    },
  });
  expect(await cfg.key("geminiApiKey")).toBe("fake-ref-value");
  vi.stubEnv("WEB_ROUTER_TEST_REF", undefined);
  expect(await cfg.key("geminiApiKey")).toBe("fake-env-fallback");
});

it("the actual SDK DNS guard rejects a private DNS answer before network calls", async () => {
  const fetchImpl = vi.fn();
  await expect(
    fetchWithSsrFGuard({
      url: "https://example.com",
      fetchImpl,
      capture: false,
      lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
    }),
  ).rejects.toBeInstanceOf(SsrFBlockedError);
  expect(fetchImpl).not.toHaveBeenCalled();
});

it("the actual SDK guard checks redirected hosts before issuing the next request", async () => {
  const fetchImpl = vi.fn(
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/" },
      }),
  );
  await expect(
    fetchWithSsrFGuard({
      url: "https://example.com",
      fetchImpl,
      capture: false,
      lookupFn: async () => [{ address: "93.184.215.14", family: 4 }],
    }),
  ).rejects.toBeInstanceOf(SsrFBlockedError);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
