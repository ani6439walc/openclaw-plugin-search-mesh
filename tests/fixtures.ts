import { vi } from "vitest";
import type { Settings } from "../src/shared.js";
import { Failure } from "../src/shared.js";

export const sample = {
  title: "Example",
  url: "https://example.com/page",
  snippet: "Found text",
};
export const config: Settings = {
  geminiModel: "gemini-2.5-flash",
  searxngUrl: "https://searx.example/search?format=json",
  key: async () => "fake-test-key",
};
export const keyless: Settings = {
  ...config,
  key: async () => {
    throw new Failure("missing_credential");
  },
};
export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
export function requestBody(init?: RequestInit): Record<string, any> {
  return JSON.parse(String(init?.body ?? "{}"));
}
export function mockMcp(
  init: RequestInit | undefined,
  tool: (
    name: string,
    args: Record<string, any>,
  ) => Response | Promise<Response> | object,
) {
  const body = requestBody(init);
  if (body.method === "initialize")
    return jsonResponse({
      jsonrpc: "2.0",
      id: body.id,
      result: { protocolVersion: "2025-03-26" },
    });
  if (body.method === "notifications/initialized")
    return new Response(null, { status: 202 });
  return Promise.resolve(tool(body.params.name, body.params.arguments)).then(
    (result) =>
      result instanceof Response
        ? result
        : jsonResponse({ jsonrpc: "2.0", id: body.id, result }),
  );
}
export function fakeDeadlines() {
  vi.useFakeTimers();
  return vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("test timeout", "TimeoutError")),
      ms,
    );
    return controller.signal;
  });
}
