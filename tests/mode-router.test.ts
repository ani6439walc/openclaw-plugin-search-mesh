import { afterEach, describe, expect, it, vi } from "vitest";
import type { DecisionRuntimeV1 } from "openclaw/plugin-sdk/decisions";
import { resolveSearchMode, scrubSensitive } from "../src/mode-router.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("scrubSensitive", () => {
  it("redacts escape-aware JSON keys (Unicode escapes) and values, KV secrets, JWTs, URL credentials, and Bearer tokens", () => {
    const input =
      '{"\\u0063lient_secret": "abc\\"def\\\\ghi", "pass\\u0077ord": "p\\"q", "normal_key": "keep_me"} token=\'x\\\'y\' https://alice:pass123@example.com Bearer tok_1234567890 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig123456789';
    const out = scrubSensitive(input);
    expect(out).not.toContain("abc");
    expect(out).not.toContain("def");
    expect(out).not.toContain("ghi");
    expect(out).not.toContain('p\\"q');
    expect(out).not.toContain("pass123");
    expect(out).not.toContain("tok_1234567890");
    expect(out).not.toContain("sig123456789");
    expect(out).toContain('"normal_key": "keep_me"');
    expect(out).toContain('"\\u0063lient_secret": "[redacted]"');
    expect(out).toContain('"pass\\u0077ord": "[redacted]"');
  });
});

describe("resolveSearchMode", () => {
  it("returns explicit mode without calling Decision API", async () => {
    const evaluate = vi.fn();
    const res = await resolveSearchMode({
      explicitMode: "academic",
      query: "transformer scaling",
      decisions: { evaluate },
    });
    expect(res).toEqual({
      mode: "academic",
      source: "explicit",
      latency_ms: 0,
    });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("uses Decision API choice result with redacted query and validated filters only (no recentTurns)", async () => {
    let seenState: Record<string, unknown> | undefined;
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>(
      async (batch, opts) => {
        seenState = batch.state as Record<string, unknown>;
        expect(batch.questions.search_mode.type).toBe("choice");
        expect(Object.keys(batch.questions.search_mode.criteria)).toEqual([
          "general",
          "news",
          "tech",
          "academic",
          "social",
          "images",
        ]);
        expect(opts.timeoutMs).toBe(1_800);
        return {
          status: "ok",
          result: {
            model: "test-decision-model",
            answers: {
              search_mode: {
                type: "choice",
                choice: "tech",
                probabilities: { tech: 0.88, general: 0.12 },
                confidence: 0.88,
              },
            },
          },
          provenance: { provider: "test", model: "test-decision-model" },
        } as Awaited<ReturnType<DecisionRuntimeV1["evaluate"]>>;
      },
    );

    const res = await resolveSearchMode({
      explicitMode: undefined,
      query:
        'debug {"\\u0063lient_secret": "s1\\"s2\\\\s3"} https://alice:secretpass@api.example.com',
      filters: { language: "en" },
      decisions: { evaluate },
    });
    expect(res.mode).toBe("tech");
    expect(res.source).toBe("decision");
    expect(res.confidence).toBe(0.88);
    expect(res.fallback_reason).toBeUndefined();
    const serialized = JSON.stringify(seenState);
    expect(serialized).not.toContain("s1");
    expect(serialized).not.toContain("s2");
    expect(serialized).not.toContain("s3");
    expect(serialized).not.toContain("secretpass");
    expect("recentTurns" in (seenState ?? {})).toBe(false);
    expect(seenState).toEqual({
      query:
        'debug {"\\u0063lient_secret": "[redacted]"} https://[redacted]@api.example.com',
      filters: { language: "en" },
    });
  });

  it("skips Decision API without extending budget when remaining timeoutMs < 100ms", async () => {
    const evaluate = vi.fn();
    const res = await resolveSearchMode({
      explicitMode: undefined,
      query: "fast",
      timeoutMs: 40,
      decisions: { evaluate },
    });
    expect(evaluate).not.toHaveBeenCalled();
    expect(res).toMatchObject({
      mode: "general",
      source: "fallback",
      fallback_reason: "budget_exhausted",
    });
  });

  it("falls back to general when confidence < 0.55", async () => {
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>(
      async () =>
        ({
          status: "ok",
          result: {
            model: "test",
            answers: {
              search_mode: {
                type: "choice",
                choice: "news",
                probabilities: { news: 0.49, general: 0.51 },
                confidence: 0.49,
              },
            },
          },
          provenance: { provider: "test", model: "test" },
        }) as Awaited<ReturnType<DecisionRuntimeV1["evaluate"]>>,
    );

    const res = await resolveSearchMode({
      explicitMode: undefined,
      query: "ambiguous query",
      decisions: { evaluate },
    });
    expect(res.mode).toBe("general");
    expect(res.source).toBe("fallback");
    expect(res.confidence).toBe(0.49);
    expect(res.fallback_reason).toBe("low_confidence");
  });

  it("falls back to general on unavailable status, timeout, thrown error, or missing runtime", async () => {
    const unavailable = await resolveSearchMode({
      explicitMode: undefined,
      query: "q",
      decisions: {
        evaluate: vi.fn(async () => ({
          status: "unavailable" as const,
          reason: "rate-limited" as const,
        })),
      },
    });
    expect(unavailable).toMatchObject({
      mode: "general",
      source: "fallback",
      fallback_reason: "rate-limited",
    });

    const errored = await resolveSearchMode({
      explicitMode: undefined,
      query: "q",
      decisions: {
        evaluate: vi.fn(async () => {
          throw new Error("boom");
        }),
      },
    });
    expect(errored).toMatchObject({
      mode: "general",
      source: "fallback",
      fallback_reason: "error",
    });

    const noRuntime = await resolveSearchMode({
      explicitMode: undefined,
      query: "q",
    });
    expect(noRuntime).toMatchObject({
      mode: "general",
      source: "fallback",
      fallback_reason: "no_decisions_runtime",
    });

    vi.useFakeTimers();
    const slowPromise = resolveSearchMode({
      explicitMode: undefined,
      query: "q",
      timeoutMs: 200,
      decisions: {
        evaluate: vi.fn(
          async (_batch, opts) =>
            new Promise((_, reject) => {
              opts.signal.addEventListener("abort", () =>
                reject(opts.signal.reason),
              );
            }),
        ),
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    const timedOut = await slowPromise;
    expect(timedOut).toMatchObject({
      mode: "general",
      source: "fallback",
      fallback_reason: "timeout",
    });
  });
});
