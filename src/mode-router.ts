import { createHash } from "node:crypto";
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
  startedAt: number;
};

export type ModeDecisionTrace = {
  mode: SearchMode;
  source: "explicit" | "decision" | "fallback";
  confidence?: number;
  latency_ms: number;
  fallback_reason?: string;
};

export const DEFAULT_DECISION_TIMEOUT_MS = 1_800;
export const MIN_DECISION_TIMEOUT_MS = 100;
export const HISTORY_READ_TIMEOUT_MS = 500;
export const MODE_CONFIDENCE_THRESHOLD = 0.55;
const MAX_TURNS = 5;
const MAX_TURN_CHARS = 300;
const MAX_QUERY_CHARS = 500;
const MAX_BRIDGE_ENTRIES = 256;
const BRIDGE_TTL_MS = 15_000;
const QUESTION_KEY = "search_mode";

const CREDENTIAL_FIELD_NAMES =
  "(?:client[_-]?secret|clientSecret|private[_-]?key|privateKey|api[_-]?key|apiKey|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|id[_-]?token|idToken|auth[_-]?token|authToken|secret[_-]?key|secretKey|secret|password|passwd|token|authorization|cookie|set-cookie|x-api-key|x-subscription-token|x-goog-api-key|x-auth-token)";

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const AUTH_SCHEME_RE = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi;
const URL_CREDS_RE = /(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const VENDOR_KEY_RE =
  /\b(?:sk|pk|fc|ghp|gho|ghu|ghs|ghr|github_pat|xoxb|xoxp|xoxa|AIza|BSA|AKIA)[A-Za-z0-9_-]{10,}\b/g;
const JSON_QUOTED_CRED_RE = new RegExp(
  `("${CREDENTIAL_FIELD_NAMES}"\\s*:\\s*")([^"\\r\\n]{2,})(")`,
  "gi",
);
const KV_CRED_RE = new RegExp(
  `\\b(${CREDENTIAL_FIELD_NAMES}\\s*[:=]\\s*)(?:'[^'\\r\\n]{2,}'|"[^"\\r\\n]{2,}"|[^\\s"',;}{\\]]{4,})`,
  "gi",
);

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

export function scrubSensitive(value: string): string {
  return value
    .replace(PEM_BLOCK_RE, "[redacted]")
    .replace(AUTH_SCHEME_RE, "[redacted]")
    .replace(URL_CREDS_RE, "$1[redacted]@")
    .replace(JWT_RE, "[redacted]")
    .replace(VENDOR_KEY_RE, "[redacted]")
    .replace(JSON_QUOTED_CRED_RE, "$1[redacted]$3")
    .replace(KV_CRED_RE, "$1[redacted]");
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
    // Always scrub before truncating so credentials near the boundary are redacted.
    const cleaned = scrubSensitive(plain).slice(0, MAX_TURN_CHARS).trim();
    if (!cleaned) continue;
    turns.push({ role, text: cleaned });
  }
  return turns.slice(-maxTurns);
}

export function fingerprintSearchArgs(args: Record<string, unknown>): string {
  const normalized = {
    query: text(args.query),
    count: args.count ?? null,
    freshness: args.freshness ?? null,
    country: args.country ?? null,
    language: args.language ?? null,
    search_lang: args.search_lang ?? null,
    date_after: args.date_after ?? null,
    date_before: args.date_before ?? null,
    domain_filter: Array.isArray(args.domain_filter)
      ? args.domain_filter
      : null,
  };
  return createHash("sha256")
    .update(JSON.stringify(normalized))
    .digest("hex")
    .slice(0, 24);
}

type StoredBridgeItem = {
  id: number;
  fingerprint: string;
  toolCallId?: string;
  entry: ToolContextEntry;
};

export function createContextBridge(options?: {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}) {
  const maxEntries = options?.maxEntries ?? MAX_BRIDGE_ENTRIES;
  const ttlMs = options?.ttlMs ?? BRIDGE_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  let nextId = 1;
  const items: StoredBridgeItem[] = [];

  function sweep(): number {
    const cutoff = now() - ttlMs;
    let removed = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].entry.createdAt <= cutoff) {
        items.splice(i, 1);
        removed++;
      }
    }
    return removed;
  }

  function enqueue(
    fingerprint: string,
    entry: Omit<ToolContextEntry, "createdAt" | "startedAt"> & {
      startedAt?: number;
    },
    toolCallId?: string,
  ): number {
    sweep();
    while (items.length >= maxEntries) {
      items.shift();
    }
    const ts = now();
    const id = nextId++;
    items.push({
      id,
      fingerprint,
      toolCallId,
      entry: {
        ...entry,
        createdAt: ts,
        startedAt: entry.startedAt ?? ts,
      },
    });
    return id;
  }

  function dequeue(fingerprint: string): ToolContextEntry | undefined {
    sweep();
    const idx = items.findIndex((item) => item.fingerprint === fingerprint);
    if (idx === -1) return undefined;
    const [found] = items.splice(idx, 1);
    if (found.entry.createdAt <= now() - ttlMs) return undefined;
    return found.entry;
  }

  function cancel(toolCallId?: string, fingerprint?: string): boolean {
    sweep();
    if (toolCallId) {
      const idx = items.findIndex((item) => item.toolCallId === toolCallId);
      if (idx !== -1) {
        items.splice(idx, 1);
        return true;
      }
      return false;
    }
    if (fingerprint) {
      const idx = items.findIndex((item) => item.fingerprint === fingerprint);
      if (idx !== -1) {
        items.splice(idx, 1);
        return true;
      }
    }
    return false;
  }

  function size(): number {
    sweep();
    return items.length;
  }

  return { enqueue, dequeue, cancel, sweep, size };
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

  const requestedTimeout = options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  if (requestedTimeout < MIN_DECISION_TIMEOUT_MS) {
    return {
      mode: "general",
      source: "fallback",
      latency_ms: elapsed(),
      fallback_reason: "budget_exhausted",
    };
  }
  const timeoutMs = Math.min(2_000, requestedTimeout);
  const decisionSignal = deadline(timeoutMs, options.signal);

  // Redact query before truncation so secrets never leave for the Decision classifier.
  const sanitizedQuery = scrubSensitive(options.query)
    .slice(0, MAX_QUERY_CHARS)
    .trim();
  const state: Record<string, unknown> = {
    query: sanitizedQuery,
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
