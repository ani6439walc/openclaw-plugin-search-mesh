import { afterEach, describe, expect, it, vi } from "vitest";
import {
  budgetFallbackResultsForHost,
  buildAnswerFootnote,
  enrichResultSnippetForHost,
  formatStructuredMetadataSuffix,
  hasValidCitations,
  synthesizeAnswer,
} from "../src/answer-synthesis.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("buildAnswerFootnote", () => {
  it("formats decision confidence, utility synth, filtered source ratio, date range, took, cached, and ignored", () => {
    const note = buildAnswerFootnote({
      mode: "academic",
      modeDecision: {
        mode: "academic",
        source: "decision",
        confidence: 0.92,
        latency_ms: 120,
      },
      engine: "firecrawl",
      synth: "utility",
      trace: [{ engine: "firecrawl", status: "ok" }],
      keptCount: 5,
      rawCount: 8,
      dates: { min: "2026-08-12", max: "2027-01-01" },
      tookMs: 2480,
      cached: true,
      ignoredParams: ["ui_lang"],
    });
    expect(note).toBe(
      "[mode=academic(0.92) | engine=firecrawl | synth=utility | trace=firecrawl:ok | sources=5/8 | dates=2026-08-12..2027-01-01 | took=2480ms | cached=true | ignored=ui_lang]",
    );
  });

  it("formats fallback reason, explicit mode, single date, and omits optional fields when absent", () => {
    const fallbackNote = buildAnswerFootnote({
      mode: "general",
      modeDecision: {
        mode: "general",
        source: "fallback",
        latency_ms: 1800,
        fallback_reason: "timeout",
      },
      engine: "gemini",
      synth: "native",
      trace: [{ engine: "gemini", status: "ok" }],
      keptCount: 3,
      rawCount: 3,
      tookMs: 120,
      ignoredParams: [],
    });
    expect(fallbackNote).toBe(
      "[mode=general(fallback:timeout) | engine=gemini | synth=native | trace=gemini:ok | sources=3 | took=120ms]",
    );

    const explicitNote = buildAnswerFootnote({
      mode: "tech",
      modeDecision: { mode: "tech", source: "explicit", latency_ms: 0 },
      engine: "brave",
      synth: "utility",
      trace: [
        { engine: "gemini", status: "skipped:no_key" },
        { engine: "brave", status: "ok" },
      ],
      keptCount: 2,
      rawCount: 2,
      dates: { min: "2026-12-01", max: "2026-12-01" },
      tookMs: 450,
      ignoredParams: [],
    });
    expect(explicitNote).toBe(
      "[mode=tech(explicit) | engine=brave | synth=utility | trace=gemini:skipped:no_key,brave:ok | sources=2 | dates=2026-12-01 | took=450ms]",
    );
  });
});

describe("synthesizeAnswer", () => {
  it("calls llm.complete with useUtilityModel: true and preserves academic and image metadata", async () => {
    const complete = vi.fn(async (params: any) => {
      expect(params.useUtilityModel).toBe(true);
      expect(params.purpose).toBe("search-mesh.answer-synthesis");
      expect(params.agentId).toBe("main");
      expect(params.messages[0].content).toContain("10.1234/test");
      expect(params.messages[0].content).toContain(
        "https://arxiv.org/pdf/2601.00001",
      );
      return { text: "Grounded synthesis [1].", stopReason: "stop" };
    });

    const academic = await synthesizeAnswer({
      query: "scaling laws",
      mode: "academic",
      agentId: "main",
      results: [
        {
          title: "Scaling Paper",
          url: "https://arxiv.org/abs/2601.00001",
          snippet: "Key findings.",
          authors: ["Alice", "Bob"],
          venue: "NeurIPS",
          doi: "10.1234/test",
          pdf_url: "https://arxiv.org/pdf/2601.00001",
        },
      ],
      llm: { complete: complete as any },
    });
    expect(academic).toContain("Grounded synthesis [1].");
    expect(academic).toContain("DOI: 10.1234/test");
    expect(academic).toContain("PDF: https://arxiv.org/pdf/2601.00001");

    const imageComplete = vi.fn(async (params: any) => {
      expect(params.systemPrompt).toContain("img_src");
      expect(params.messages[0].content).toContain(
        "https://cdn.example.com/pic.jpg",
      );
      expect(params.messages[0].content).toContain("1920 x 1080");
      return {
        text: "Found sunset image [1].",
        stopReason: "end_turn",
      };
    });
    const imageOut = await synthesizeAnswer({
      query: "sunset photo",
      mode: "images",
      results: [
        {
          title: "Sunset",
          url: "https://cdn.example.com/pic.jpg",
          snippet: "Unsplash",
          img_src: "https://cdn.example.com/pic.jpg",
          resolution: "1920 x 1080",
        },
      ],
      llm: { complete: imageComplete as any },
    });
    expect(imageOut).toContain("Found sunset image [1].");
    expect(imageOut).toContain("Image: https://cdn.example.com/pic.jpg");
    expect(imageOut).toContain("Resolution: 1920 x 1080");
  });

  it("rejects undefined/truncated stopReason, uncited drafts, and any out-of-range numeric citation regardless of digit length", async () => {
    expect(hasValidCitations("See [1] and [1000].", 2)).toBe(false);
    expect(hasValidCitations("See [0].", 2)).toBe(false);
    expect(hasValidCitations("See [1] and [2].", 2)).toBe(true);

    expect(
      await synthesizeAnswer({
        query: "q",
        mode: "general",
        results: [{ title: "T", url: "https://example.com", snippet: "S" }],
        llm: {
          complete: vi.fn(async () => ({
            text: "Missing stopReason [1].",
          })) as any,
        },
      }),
    ).toBeUndefined();

    expect(
      await synthesizeAnswer({
        query: "q",
        mode: "general",
        results: [{ title: "T", url: "https://example.com", snippet: "S" }],
        llm: {
          complete: vi.fn(async () => ({
            text: "Truncated answer [1]...",
            stopReason: "length",
          })) as any,
        },
      }),
    ).toBeUndefined();

    expect(
      await synthesizeAnswer({
        query: "q",
        mode: "general",
        results: [{ title: "T", url: "https://example.com", snippet: "S" }],
        llm: {
          complete: vi.fn(async () => ({
            text: "Answer without any citation markers.",
            stopReason: "stop",
          })) as any,
        },
      }),
    ).toBeUndefined();

    expect(
      await synthesizeAnswer({
        query: "q",
        mode: "general",
        results: [{ title: "T", url: "https://example.com", snippet: "S" }],
        llm: {
          complete: vi.fn(async () => ({
            text: "Valid [1] and huge out-of-range [12345].",
            stopReason: "stop",
          })) as any,
        },
      }),
    ).toBeUndefined();
  });

  it("labels page URL as Source: when img_src is absent and places metadata + ignored notice before long prose", () => {
    const suffix = formatStructuredMetadataSuffix("images", [
      {
        title: "Gallery Page",
        url: "https://example.com/gallery",
        snippet: "",
      },
    ]);
    expect(suffix).toBe(
      "[1] Gallery Page — Source: https://example.com/gallery",
    );
    expect(suffix).not.toContain("Image:");

    const longAbstract = "A".repeat(1_800);
    const enriched = enrichResultSnippetForHost(
      {
        title: "Long Paper",
        url: "https://arxiv.org/abs/2601.00001",
        snippet: longAbstract,
        authors: ["Alice"],
        doi: "10.48550/arXiv.2601.00001",
        pdf_url: "https://arxiv.org/pdf/2601.00001",
      },
      "academic",
      "[ignored=ui_lang]",
    );
    expect(enriched.length).toBeLessThanOrEqual(1_500);
    expect(
      enriched.startsWith(
        "[ignored=ui_lang] | DOI: 10.48550/arXiv.2601.00001 | PDF: https://arxiv.org/pdf/2601.00001 | Authors: Alice | ",
      ),
    ).toBe(true);
  });

  it("budgets 10 long-URL + long-title fallback rows within host 20,000-char cap so DOI, PDF, and ignored notice survive", () => {
    const longRows = Array.from({ length: 10 }, (_, i) => ({
      title: `Paper ${i} ` + "T".repeat(400),
      url: `https://arxiv.org/abs/2601.0000${i}?pad=${"u".repeat(1_850)}`,
      snippet: "Abstract prose ".repeat(120),
      authors: ["Alice", "Bob"],
      doi: `10.48550/arXiv.2601.0000${i}`,
      pdf_url: `https://arxiv.org/pdf/2601.0000${i}`,
    }));

    const budgeted = budgetFallbackResultsForHost(
      longRows,
      "academic",
      "[ignored=ui_lang]",
      20_000,
    );
    expect(budgeted.length).toBeGreaterThanOrEqual(1);
    expect(budgeted.length).toBeLessThan(10);
    // Simulate OpenClaw's URL-first, title-before-snippet 20,000-char budget
    const urlTotal = budgeted.reduce((s, r) => s + r.url.length, 0);
    const perRow = Math.floor((20_000 - urlTotal) / budgeted.length);
    for (let i = 0; i < budgeted.length; i++) {
      const row = budgeted[i];
      expect(row.title.length + row.snippet.length).toBeLessThanOrEqual(perRow);
      expect(row.snippet).toContain(`DOI: 10.48550/arXiv.2601.0000${i}`);
      expect(row.snippet).toContain(`PDF: https://arxiv.org/pdf/2601.0000${i}`);
    }
    expect(budgeted[0].snippet).toContain("[ignored=ui_lang]");
  });

  it("degrades safely to undefined on error, empty output, stopReason error, or timeout", async () => {
    expect(
      await synthesizeAnswer({
        query: "q",
        mode: "general",
        results: [{ title: "T", url: "https://example.com", snippet: "S" }],
        llm: {
          complete: vi.fn(async () => {
            throw new Error("llm down");
          }) as any,
        },
      }),
    ).toBeUndefined();

    expect(
      await synthesizeAnswer({
        query: "q",
        mode: "general",
        results: [{ title: "T", url: "https://example.com", snippet: "S" }],
        llm: {
          complete: vi.fn(async () => ({ text: "   " })) as any,
        },
      }),
    ).toBeUndefined();

    expect(
      await synthesizeAnswer({
        query: "q",
        mode: "general",
        results: [{ title: "T", url: "https://example.com", snippet: "S" }],
        llm: {
          complete: vi.fn(async () => ({
            text: "partial",
            stopReason: "error",
          })) as any,
        },
      }),
    ).toBeUndefined();

    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(
        () =>
          controller.abort(new DOMException("synth timeout", "TimeoutError")),
        ms,
      );
      return controller.signal;
    });
    const slow = synthesizeAnswer({
      query: "q",
      mode: "general",
      results: [{ title: "T", url: "https://example.com", snippet: "S" }],
      timeoutMs: 200,
      llm: { complete: vi.fn(() => new Promise(() => {})) as any },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(await slow).toBeUndefined();
  });
});
