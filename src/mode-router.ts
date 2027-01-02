import type {
  DecisionBatch,
  DecisionRuntimeV1,
} from "openclaw/plugin-sdk/decisions";
import {
  abortable,
  choice,
  deadline,
  searchModes,
  type SearchMode,
} from "./shared.js";

export type ModeDecisionTrace = {
  mode: SearchMode;
  source: "explicit" | "decision" | "fallback";
  confidence?: number;
  latency_ms: number;
  fallback_reason?: string;
};

export const DEFAULT_DECISION_TIMEOUT_MS = 1_800;
export const MIN_DECISION_TIMEOUT_MS = 100;
export const MODE_CONFIDENCE_THRESHOLD = 0.55;
const MAX_QUERY_CHARS = 500;
const QUESTION_KEY = "search_mode";

const CREDENTIAL_FIELD_NAMES =
  "(?:client[_-]?secret|clientSecret|private[_-]?key|privateKey|api[_-]?key|apiKey|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|id[_-]?token|idToken|auth[_-]?token|authToken|secret[_-]?key|secretKey|secret|password|passwd|token|authorization|cookie|set-cookie|x-api-key|x-subscription-token|x-goog-api-key|x-auth-token)";
const CREDENTIAL_FIELD_EXACT_RE = new RegExp(
  `^${CREDENTIAL_FIELD_NAMES}$`,
  "i",
);

const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi;
const AUTH_SCHEME_RE = /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}\b/gi;
const URL_CREDS_RE = /(https?:\/\/)([^/\s:@]+:[^/\s@]+)@/gi;
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const VENDOR_KEY_RE =
  /\b(?:sk|pk|fc|ghp|gho|ghu|ghs|ghr|github_pat|xoxb|xoxp|xoxa|AIza|BSA|AKIA)[A-Za-z0-9_-]{10,}\b/g;
// Generic escape-aware JSON "key": "value" matcher so Unicode/backslash escapes in key names
// (e.g. "\u0063lient_secret") are canonicalized before checking CREDENTIAL_FIELD_EXACT_RE.
const JSON_QUOTED_PAIR_RE =
  /"((?:[^"\\\r\n]|\\.)+)"(\s*:\s*)"((?:[^"\\\r\n]|\\.)*)"/g;
// Escape-aware single/double-quoted or unquoted key=value / key: value credential fields.
const KV_CRED_RE = new RegExp(
  `\\b(${CREDENTIAL_FIELD_NAMES}\\s*[:=]\\s*)(?:'(?:[^'\\\\\\r\\n]|\\\\.)+'|"(?:[^"\\\\\\r\\n]|\\\\.)+"|[^\\s"',;}{\\]]{4,})`,
  "gi",
);

function decodeJsonStringKey(rawKey: string): string {
  try {
    const decoded = JSON.parse(`"${rawKey}"`);
    if (typeof decoded === "string") return decoded;
  } catch {
    // Fall back to best-effort Unicode/backslash unescaping for malformed fragments.
  }
  return rawKey
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/\\(.)/g, "$1");
}

const MODE_QUESTIONS = {
  [QUESTION_KEY]: {
    type: "choice",
    instructions:
      "Choose the single best web search mode for the query using the query and active search filters.",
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
    .replace(
      JSON_QUOTED_PAIR_RE,
      (full, rawKey: string, sep: string, rawVal: string) => {
        if (!rawVal) return full;
        const canonicalKey = decodeJsonStringKey(rawKey).trim();
        return CREDENTIAL_FIELD_EXACT_RE.test(canonicalKey)
          ? `"${rawKey}"${sep}"[redacted]"`
          : full;
      },
    )
    .replace(KV_CRED_RE, "$1[redacted]");
}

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

  // Redact query before truncation so secrets do not reach the Decision classifier.
  const sanitizedQuery = scrubSensitive(options.query)
    .slice(0, MAX_QUERY_CHARS)
    .trim();
  const state: Record<string, unknown> = {
    query: sanitizedQuery,
  };
  if (options.filters && Object.keys(options.filters).length > 0) {
    state.filters = options.filters;
  }

  try {
    const outcome = await abortable(decisionSignal, () =>
      options.decisions!.evaluate(
        {
          state: state as DecisionBatch["state"],
          questions: MODE_QUESTIONS,
        },
        {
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
