# Search Mesh development

The package name is `openclaw-plugin-search-mesh`. Keep the plugin ID `search-mesh`, TypeScript ESM output at `dist/index.js`, and package manager `pnpm@12.15.0`. The release, SDK development and peer dependencies, and OpenClaw build metadata are pinned to OpenClaw 2026.12.27. The `compat.pluginApi` range `>=2026.12.27` declares the minimum supported API version. When configuring an existing Gateway, merge `search-mesh` into `plugins.allow` and preserve the other plugin IDs.

## Code map

- `index.ts` registers the official SDK `web_search` and `web_fetch` providers only (no explicit `registerTool` registrations), plus `before_tool_call` and `after_tool_call` hooks (`matcher: ["web_search"]`) in `full` mode to bridge recent conversation turns via an opaque in-memory `_smCtxId` nonce into Decision API mode routing. Register provider factories in `full`, `discovery`, and `tool-discovery` modes. Discovery registers factories and schemas without making requests.
- `src/mode-router.ts` owns the bounded TTL `_smCtxId` context bridge, 5-turn user/assistant plain-text extraction (filtering tool blocks and scrubbing obvious credentials), and Decision API `choice` mode classification (6 modes, `1.5–2s` timeout, `< 0.55` confidence fail-open to `general`).
- `src/search.ts` owns per-mode `MODE_CHAINS` fallback routing (with optional config `chains` overrides), filter validation/normalization (`domain_filter`, `date_after`, `date_before`, `country`, `language` / `search_lang`), silent ignoring of unsupported schema fields, Gemini/Firecrawl/SearXNG adapters, 30-second total budget deadlines, 0ms `skipped:no_key` skipping, and the 15-minute LRU cache.
- `src/brave.ts` owns the Brave Web Search REST adapter (`GET https://api.search.brave.com/res/v1/web/search`, `X-Subscription-Token`, `country`, `search_lang`, and `freshness`).
- `src/anysearch.ts` owns the AnySearch REST search adapter (`POST https://api.anysearch.com/v1/search` with `code.doc`+`code.qa`, `academic.paper`, and `resource.image` parsers) as well as the Streamable HTTP MCP transport (`openAnySearch` / `anySearchExtract`) retained exclusively for `web_fetch`.
- `src/fetch.ts` owns the guarded direct fetch, extraction, remote fallback and blocked-page guidance.
- `src/shared.ts` owns config and SecretRef lookup (`geminiApiKey`, `braveApiKey`, `anySearchApiKey`, `firecrawlApiKey`, `chains`), response size limits, deadline propagation and sanitized failure codes.
- `openclaw.plugin.json` is the config and capability contract (`activation.onStartup: true`, `webSearchProviders` and `webFetchProviders` only, no explicit `tools`).

## Routing and SDK contracts

- **Automatic mode routing**: When `mode` is omitted on `web_search`, `before_tool_call` (`matcher: ["web_search"]`) fetches up to 15 session messages via `api.runtime.subagent.getSessionMessages` (fail-open), keeps the last 5 sanitized user/assistant plain-text turns in a bounded TTL map under an opaque `_smCtxId` nonce, and `execute` immediately strips `_smCtxId` before validation/caching. `api.runtime.decisions.evaluate` (`type: "choice"`, 6 modes, `1.8s` timeout) selects `mode`; non-`ok`, timeout, error, or confidence `< 0.55` safely falls back to `general`. `after_tool_call` and TTL sweeps clean up unused nonces.
- **Per-mode chains (`MODE_CHAINS`)**:
  - `general` / `social`: `gemini -> brave -> anysearch -> firecrawl -> searxng`
  - `news`: `gemini -> firecrawl -> brave -> searxng`
  - `tech`: `gemini -> anysearch -> brave -> firecrawl -> searxng`
  - `academic`: `firecrawl -> anysearch -> gemini -> searxng`
  - `images`: `anysearch -> searxng -> firecrawl`
  - Total budget is `30s` (including Decision API time); per-engine caps are `gemini 6s`, `brave 4s`, `anysearch 6s`, `firecrawl 5s`, `searxng 10s` (truncated to remaining budget). Key-required engines (`gemini`, `brave`, `firecrawl`) without credentials record `skipped:no_key` in 0ms; `anysearch` REST works with optional Bearer `anySearchApiKey` or anonymously.
- **Backend payload alignment**:
  - **AnySearch (`web_search`)**: REST `POST https://api.anysearch.com/v1/search` (`general`/`social` empty tag, `tech` parallel `code.doc`+`code.qa` merged & deduped, `academic` `academic.paper` with label/Abstract/DOI/arXiv PDF parsing, `images` `resource.image` with `params: { type: "discover" }` and `img_src`/Dimensions parsing, plus `language` `lang[-TERRITORY]` and optional Bearer key). `web_fetch` continues to use MCP `openAnySearch`/`anySearchExtract`.
  - **Firecrawl**: `POST https://api.firecrawl.dev/v2/search` without `scrapeOptions`; `general`/`tech`/`social` -> `sources: ["web"]`, `news` -> `sources: ["news"]`, `academic` -> native `sources: ["papers"]` with `date: { from }` and `primaryId` (`arxiv`/`doi`/`pmcid`/`pmid`) URL + arXiv `pdf_url` parsing, `images` -> `sources: ["images"]` without `tbs`.
  - **Brave**: `GET https://api.search.brave.com/res/v1/web/search` with `X-Subscription-Token`, `q` (+ `site:`), `count`, `country`, `search_lang`, and `freshness` (`pd`/`pw`/`pm`/`py` or `YYYY-MM-DDtoYYYY-MM-DD`).
  - **SearXNG**: Single category tab per mode (`general`/`news`/`it`/`science`/`images`; `social -> general`), `language` + `country` merged into `lang-REGION` when applicable, `date_after` mapped to closest `time_range`, and never injecting `after:`/`before:` into `q` (post-filter enforces exact date bounds and `domain_filter`).
- **Output contracts & filters**: The native `web_search` provider supports `freshness`, `domain_filter` (max 20 validated public hostnames), `date_after` / `date_before` (strict `YYYY-MM-DD >= 1970-01-01`, non-inverted; overrides `freshness`), `country`, and `language` (falling back to `search_lang`). Known unsupported schema fields (`ui_lang`, `max_tokens`, `max_tokens_per_page`) are recorded by allowlisted name; arbitrary unknown keys are counted as `unknown:<N>` (never emitting raw caller key names or `_smCtxId` in logs, footnotes, or cache). All engines log `mode`, `mode_source`, `mode_confidence`, `mode_latency_ms`, `mode_fallback_reason`, `engine_used`, `fallback_trace`, and sanitized `ignored_params` to `api.logger?.debug` without secrets. Gemini grounded summary returns `{ content, citations }` (`kind: "answer"`) with `[engine=gemini | mode=... | trace=...]` when all citations pass URL/filter checks and fit within the shared `20,000`-char budget; otherwise returns `{ results }`.
- **Native `web_fetch` adapter**: Retains `mode: "auto"` by default and preserves direct origin `404`/`410` termination, HTML login-form/CAPTCHA wall detection, and Firecrawl -> AnySearch MCP extraction without regression.

## Verification

Run `pnpm install --frozen-lockfile`, `pnpm run format:check`, `pnpm run typecheck`, `pnpm test -- --maxWorkers=1 --no-file-parallelism`, `pnpm run build`, and `pnpm pack --dry-run`. The CI matrix runs the install, format, typecheck, serial tests and build on Node 24 and 26. Use the README's isolated loader procedure after SDK or registration changes.

Tests use fixtures, synthetic credentials and mocked HTTP. Preserve independent verification of the SDK's SSRF guard and pipeline routing. Never read production `.env`, send real keys in fixtures, log authorization values, or print upstream errors. Preserve guarded redirects and the public-address checks before vendor extraction. Keep `x_search` outside the plugin. Use an isolated OpenClaw state directory for validation and get authorization before deploying or restarting a Gateway.

## Prompt cache invariants

This plugin registers `web_search` and `web_fetch` providers plus `before_tool_call` / `after_tool_call` hooks scoped to `web_search`. It does **not** register `before_prompt_build` or Context Engine hooks, does **not** inject session prompt context, and does **not** mutate message history. Any future prompt or context injection must follow OpenClaw `2026.12.27` `docs/plugins/hooks/prompt-and-session.md` and `docs/reference/prompt-caching.md`:

- **Static system prompt only**: `before_prompt_build` (`systemPrompt`, `prependSystemContext`, `appendSystemContext`) and Context Engine `assemble()` (`systemPromptAddition`) may hold only session-static rules. Per-turn dynamic context (memory recall, environment hints, live state, timestamps) must use `prependContext` or `appendContext`.
- **Append-only history**: Context Engine / message-array handling must never mutate in place (e.g., overwriting with a fresh `Date.now()`) or delete previously sent messages (e.g., `dropMarked()`), except at rebuild boundaries (compaction, `/new`, `/reset`), to avoid non-compaction `historyRewrite` invalidating the prefix cache.
- **Prefix-stability tests**: New or modified context-injecting behavior must include unit tests verifying prefix stability (no non-compaction `historyRewrite`).
