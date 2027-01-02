import { afterEach, describe, expect, it, vi } from "vitest";
import type { DecisionRuntimeV1 } from "openclaw/plugin-sdk/decisions";
import {
  createContextBridge,
  extractRecentTurns,
  resolveSearchMode,
} from "../src/mode-router.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("extractRecentTurns", () => {
  it("keeps up to 5 recent user/assistant plain-text turns, filters tool blocks, and scrubs secrets", () => {
    const messages = [
      { role: "system", content: "System instructions" },
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: "Turn 2" },
      { role: "tool", content: "Raw tool output should be ignored" },
      { role: "user", content: "Turn 3" },
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "Internal reasoning" },
          { type: "tool_use", name: "web_search", input: { query: "x" } },
          { type: "text", text: "Turn 4 answer" },
        ],
      },
      { role: "user", content: "Turn 5 with Bearer abcdef1234567890" },
      {
        role: "assistant",
        content: 'Turn 6 {"api_key": "supersecretvalue123", "ok": true}',
      },
      {
        role: "user",
        content: [
          { type: "tool_result", content: "ignored tool result" },
          { type: "text", text: "Turn 7 " + "x".repeat(400) },
        ],
      },
    ];

    const turns = extractRecentTurns(messages);
    expect(turns).toHaveLength(5);
    expect(turns.map((t) => t.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
    ]);
    expect(turns[0].text).toBe("Turn 3");
    expect(turns[1].text).toBe("Turn 4 answer");
    expect(turns[2].text).toBe("Turn 5 with [redacted]");
    expect(turns[3].text).toBe('Turn 6 {"api_key": "[redacted]", "ok": true}');
    expect(turns[4].text.length).toBeLessThanOrEqual(300);
    expect(turns[4].text).toMatch(/^Turn 7 x+$/);
  });

  it("redacts credentials in query and recentTurns in the payload sent to Decision evaluate", async () => {
    let seenState: Record<string, unknown> | undefined;
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>(async (batch) => {
      seenState = batch.state as Record<string, unknown>;
      return {
        status: "ok",
        result: {
          model: "test",
          answers: {
            search_mode: {
              type: "choice",
              choice: "tech",
              probabilities: { tech: 0.9 },
              confidence: 0.9,
            },
          },
        },
        provenance: { provider: "test", model: "test" },
      } as Awaited<ReturnType<DecisionRuntimeV1["evaluate"]>>;
    });

    await resolveSearchMode({
      explicitMode: undefined,
      query:
        "debug https://alice:secretpass@api.example.com with Bearer tok_1234567890",
      filters: { language: "en" },
      context: {
        sessionKey: "s1",
        agentId: "main",
        recentTurns: extractRecentTurns([
          { role: "user", content: '{"password": "mysecretpassword"}' },
        ]),
        createdAt: Date.now(),
        startedAt: Date.now(),
      },
      decisions: { evaluate },
    });

    const serialized = JSON.stringify(seenState);
    expect(serialized).not.toContain("secretpass");
    expect(serialized).not.toContain("tok_1234567890");
    expect(serialized).not.toContain("mysecretpassword");
    expect(seenState).toMatchObject({
      query: "debug https://[redacted]@api.example.com with [redacted]",
      filters: { language: "en" },
      recentTurns: [{ role: "user", text: '{"password": "[redacted]"}' }],
    });
  });
});

describe("createContextBridge", () => {
  it("stores, consumes once, removes, sweeps expired entries, and caps size", () => {
    let clock = 1_000;
    const bridge = createContextBridge({
      maxEntries: 2,
      ttlMs: 5_000,
      now: () => clock,
    });

    const t1 = bridge.put({
      sessionKey: "s1",
      agentId: "main",
      recentTurns: [{ role: "user", text: "hi" }],
    });
    expect(t1).toMatch(/^[a-f0-9]{32}$/);
    expect(bridge.size()).toBe(1);

    // Consume deletes immediately
    const consumed = bridge.consume(t1);
    expect(consumed?.sessionKey).toBe("s1");
    expect(bridge.consume(t1)).toBeUndefined();
    expect(bridge.size()).toBe(0);

    // Max size eviction
    const a = bridge.put({ recentTurns: [] });
    const b = bridge.put({ recentTurns: [] });
    const c = bridge.put({ recentTurns: [] });
    expect(bridge.size()).toBe(2);
    expect(bridge.consume(a)).toBeUndefined();
    expect(bridge.remove(b)).toBe(true);
    expect(bridge.size()).toBe(1);

    // TTL expiration
    clock += 6_000;
    expect(bridge.consume(c)).toBeUndefined();
    expect(bridge.size()).toBe(0);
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

  it("uses Decision API choice result when status is ok and confidence >= 0.55", async () => {
    const evaluate = vi.fn<DecisionRuntimeV1["evaluate"]>(
      async (batch, opts) => {
        expect(batch.questions.search_mode.type).toBe("choice");
        expect(Object.keys(batch.questions.search_mode.criteria)).toEqual([
          "general",
          "news",
          "tech",
          "academic",
          "social",
          "images",
        ]);
        expect(opts.agentId).toBe("main");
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
      query: "TypeScript 5.8 isolatedDeclarations error",
      filters: { language: "en" },
      context: {
        sessionKey: "agent:main:test",
        agentId: "main",
        recentTurns: [{ role: "user", text: "debugging tsc build" }],
        createdAt: Date.now(),
      },
      decisions: { evaluate },
    });
    expect(res.mode).toBe("tech");
    expect(res.source).toBe("decision");
    expect(res.confidence).toBe(0.88);
    expect(res.fallback_reason).toBeUndefined();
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
