import { randomBytes } from "node:crypto";
import type {
  DecisionBatch,
  DecisionRuntimeV1,
} from "openclaw/plugin-sdk/decisions";
import {
  abortable,
  choice,
  deadline,
  record,
  rows,
  searchModes,
  text,
  type SearchMode,
} from "./shared.js";

export type RecentTurn = {
  role: "user" | "assistant";
  text: string;
};

export type ToolContextEntry = {
  sessionKey?: string;
  agentId?: string;
  recentTurns: RecentTurn[];
  createdAt: number;
};

export type ModeDecisionTrace = {
  mode: SearchMode;
  source: "explicit" | "decision" | "fallback";
  confidence?: number;
  latency_ms: number;
  fallback_reason?: string;
};

export const DEFAULT_DECISION_TIMEOUT_MS = 1_800;
export const MODE_CONFIDENCE_THRESHOLD = 0.55;
const MAX_TURNS = 5;
const MAX_TURN_CHARS = 300;
const MAX_BRIDGE_ENTRIES = 256;
const BRIDGE_TTL_MS = 60_000;
const QUESTION_KEY = "search_mode";

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\b(?:sk|pk|fc|ghp|gho|ghu|ghs|ghr|xoxb|xoxp|xoxa|AIza|BSA)[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret[_-]?key|password|passwd|authorization)\s*[:=]\s*["']?[^\s"',;]{6,}["']?/gi,
];

const MODE_QUESTIONS = {
  [QUESTION_KEY]: {
    type: "choice",
    instructions:
      "Choose the single best web search mode for the query using the query, active search filters, and recent conversation turns.",
    criteria: {
      general:
        "Broad everyday web questions, general knowledge, products, travel, definitions, or mixed queries that do not clearly fit a specialized vertical.",
      news: "Breaking news, current events, recent announcements, market or political developments, or time-sensitive reporting.",
      tech: "Software engineering, programming languages, APIs, official docs, GitHub issues/releases, RFCs, debugging errors, DevOps, or Stack Overflow questions.",
      academic:
        "Scholarly papers, scientific research, arXiv/PubMed/DOI citations, peer-reviewed studies, benchmarks, or mathematical/scientific literature.",
      social:
        "Community opinions, user reviews, personal experiences, Reddit/Hacker News/forum discussions, or social sentiment.",
      images:
        "Explicit requests to find photos, pictures, diagrams, wallpapers, icons, logos, or visual image assets.",
    },
  },
} satisfies DecisionBatch["questions"];

function scrubSensitive(value: string): string {
  let out = value;
  for (const pattern of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, "[redacted]");
  }
  return out;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      const trimmed = block.trim();
      if (trimmed) parts.push(trimmed);
      continue;
    }
    const item = record(block);
    const type = text(item.type);
    // Only keep plain text blocks; skip tool calls, tool results, thinking, and media.
    if (type === "text" || (!type && typeof item.text === "string")) {
      const value = text(item.text);
      if (value) parts.push(value);
    }
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

export function extractRecentTurns(
  messages: unknown,
  maxTurns = MAX_TURNS,
): RecentTurn[] {
  const list = rows(messages);
  const turns: RecentTurn[] = [];
  for (const raw of list) {
    const msg = record(raw);
    const role = text(msg.role);
    if (role !== "user" && role !== "assistant") continue;
    const plain = extractMessageText(msg.content ?? msg.text);
    if (!plain) continue;
    const cleaned = scrubSensitive(plain).slice(0, MAX_TURN_CHARS).trim();
    if (!cleaned) continue;
    turns.push({ role, text: cleaned });
  }
  return turns.slice(-maxTurns);
}

export function createContextBridge(options?: {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}) {
  const maxEntries = options?.maxEntries ?? MAX_BRIDGE_ENTRIES;
  const ttlMs = options?.ttlMs ?? BRIDGE_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const store = new Map<string, ToolContextEntry>();

  function sweep(): number {
    const cutoff = now() - ttlMs;
    let removed = 0;
    for (const [token, entry] of store) {
      if (entry.createdAt <= cutoff) {
        store.delete(token);
        removed++;
      }
    }
    return removed;
  }

  function put(entry: Omit<ToolContextEntry, "createdAt">): string {
    sweep();
    while (store.size >= maxEntries) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
    const token = randomBytes(16).toString("hex");
    store.set(token, { ...entry, createdAt: now() });
    return token;
  }

  function consume(token: unknown): ToolContextEntry | undefined {
    sweep();
    if (typeof token !== "string" || !token) return undefined;
    const entry = store.get(token);
    store.delete(token);
    if (!entry) return undefined;
    if (entry.createdAt <= now() - ttlMs) return undefined;
    return entry;
  }

  function remove(token: unknown): boolean {
    sweep();
    if (typeof token !== "string" || !token) return false;
    return store.delete(token);
  }

  function size(): number {
    sweep();
    return store.size;
  }

  return { put, consume, remove, sweep, size };
}

export type ContextBridge = ReturnType<typeof createContextBridge>;

function extractConfidence(answer: {
  choice: string;
  probabilities?: Readonly<Record<string, number>>;
  confidence?: number;
}): number | undefined {
  if (
    typeof answer.confidence === "number" &&
    Number.isFinite(answer.confidence) &&
    answer.confidence >= 0 &&
    answer.confidence <= 1
  ) {
    return answer.confidence;
  }
  const prob = answer.probabilities?.[answer.choice];
  if (
    typeof prob === "number" &&
    Number.isFinite(prob) &&
    prob >= 0 &&
    prob <= 1
  ) {
    return prob;
  }
  return undefined;
}

export async function resolveSearchMode(options: {
  explicitMode: unknown;
  query: string;
  filters?: Record<string, unknown>;
  context?: ToolContextEntry;
  decisions?: Pick<DecisionRuntimeV1, "evaluate">;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<ModeDecisionTrace> {
  if (options.explicitMode !== undefined) {
    const mode = choice(options.explicitMode, searchModes, "general");
    return { mode, source: "explicit", latency_ms: 0 };
  }

  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);

  if (!options.decisions?.evaluate) {
    return {
      mode: "general",
      source: "fallback",
      latency_ms: elapsed(),
      fallback_reason: "no_decisions_runtime",
    };
  }

  const timeoutMs = Math.max(
    100,
    Math.min(2_000, options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS),
  );
  const decisionSignal = deadline(timeoutMs, options.signal);

  const state: Record<string, unknown> = {
    query: options.query.slice(0, 500),
  };
  if (options.filters && Object.keys(options.filters).length > 0) {
    state.filters = options.filters;
  }
  if (options.context?.recentTurns.length) {
    state.recentTurns = options.context.recentTurns;
  }

  try {
    const outcome = await abortable(decisionSignal, () =>
      options.decisions!.evaluate(
        {
          state: state as DecisionBatch["state"],
          questions: MODE_QUESTIONS,
        },
        {
          ...(options.context?.agentId
            ? { agentId: options.context.agentId }
            : {}),
          purpose: "search-mesh.mode_routing",
          rubricVersion: "1",
          timeoutMs,
          signal: decisionSignal,
        },
      ),
    );
    if (!outcome || outcome.status !== "ok") {
      const fallbackReason =
        outcome?.status === "unavailable"
          ? outcome.reason === "deadline"
            ? "timeout"
            : outcome.reason
          : "invalid_outcome";
      return {
        mode: "general",
        source: "fallback",
        latency_ms: elapsed(),
        fallback_reason: fallbackReason,
      };
    }

    const answer = outcome.result?.answers?.[QUESTION_KEY];
    if (
      !answer ||
      answer.type !== "choice" ||
      !(searchModes as readonly string[]).includes(answer.choice)
    ) {
      return {
        mode: "general",
        source: "fallback",
        latency_ms: elapsed(),
        fallback_reason: "invalid_answer",
      };
    }

    const confidence = extractConfidence(answer);
    if (confidence === undefined || confidence < MODE_CONFIDENCE_THRESHOLD) {
      return {
        mode: "general",
        source: "fallback",
        ...(confidence !== undefined ? { confidence } : {}),
        latency_ms: elapsed(),
        fallback_reason:
          confidence === undefined ? "missing_confidence" : "low_confidence",
      };
    }

    return {
      mode: answer.choice as SearchMode,
      source: "decision",
      confidence,
      latency_ms: elapsed(),
    };
  } catch (error) {
    options.signal?.throwIfAborted();
    const isTimeout =
      decisionSignal.aborted ||
      (error instanceof Error && error.name === "TimeoutError");
    return {
      mode: "general",
      source: "fallback",
      latency_ms: elapsed(),
      fallback_reason: isTimeout ? "timeout" : "error",
    };
  }
}
