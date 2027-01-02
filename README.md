# OpenClaw Search Mesh

Search Mesh is a TypeScript ESM plugin for OpenClaw **2026.12.27**. The `compat.pluginApi` range `>=2026.12.27` declares the minimum supported plugin API version. It routes public web search and page extraction through multiple backends via OpenClaw's built-in `web_search` and `web_fetch` provider contracts, with automatic Decision API mode routing when `mode` is omitted.

## Configuration

Build the plugin, then add this configuration to your OpenClaw settings. Use the absolute path to the repository or installed package. Merge `search-mesh` into your existing `plugins.allow` list and retain the other plugin IDs.

```json
{
  "plugins": {
    "allow": ["search-mesh"],
    "load": { "paths": ["/absolute/path/to/openclaw-plugin-search-mesh"] },
    "entries": {
      "search-mesh": {
        "enabled": true,
        "config": {
          "geminiModel": "gemini-2.5-flash",
          "geminiApiKey": {
            "source": "env",
            "provider": "default",
            "id": "GEMINI_API_KEY"
          },
          "braveApiKey": {
            "source": "env",
            "provider": "default",
            "id": "BRAVE_API_KEY"
          }
        }
      }
    }
  },
  "tools": {
    "web": {
      "search": { "enabled": true, "provider": "search-mesh" },
      "fetch": { "enabled": true, "provider": "search-mesh" }
    }
  }
}
```

Each key is optional. The plugin accepts OpenClaw SecretRefs (`env`, `file`, `exec`, `store`) or a string. Prefer SecretRefs or environment variables for production. Set environment variables through your existing secret injection process. The plugin uses the matching environment variable when the config key is absent or the SecretRef cannot resolve. Key-required search engines (`gemini`, `brave`, `firecrawl`) without credentials record `skipped:no_key` in 0ms; `anysearch` REST works anonymously when `anySearchApiKey` is absent.

| Plugin config key | Purpose or default                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `geminiApiKey`    | `GEMINI_API_KEY`                                                                                                                           |
| `braveApiKey`     | `BRAVE_API_KEY`                                                                                                                            |
| `anySearchApiKey` | `ANYSEARCH_API_KEY` (optional for REST search; required for MCP `web_fetch` extract fallback)                                              |
| `firecrawlApiKey` | `FIRECRAWL_API_KEY`                                                                                                                        |
| `geminiModel`     | `gemini-2.5-flash`. Provide the model ID without the `models/` prefix.                                                                     |
| `searxngUrl`      | `https://searxng.ai-planet.knative.weii.cloud/search?format=json`. An operator-controlled HTTP(S) endpoint accepting SearXNG JSON queries. |
| `chains`          | Optional per-mode engine order overrides (`general`, `news`, `tech`, `academic`, `social`, `images`).                                      |

The plugin registers only the official `web_search` and `web_fetch` providers (`search-mesh`), with no hooks or separate plugin-prefixed tools (`activation.onStartup: false`). `x_search` continues to be supplied independently by `@openclaw/xai`.

### SDK behavior in 2026.12.27

- **Automatic mode routing**: When `mode` is omitted on `web_search`, the provider calls `api.runtime.decisions.evaluate` (`type: "choice"`, 6 modes, `<= 1.8s` timeout; skipped if remaining budget `< 100ms`) using only escape-aware redacted `query` text and validated/bounded filter hints; any non-`ok` outcome, timeout, error, or confidence `< 0.55` safely falls back to `general`. Conversation transcript bridging is intentionally omitted until OpenClaw core provides a per-invocation/session identity on `WebSearchProviderToolExecutionContext`, so Search Mesh registers no hooks and never reads or mutates session transcripts or system prompts.
- **Built-in `web_search`**: Calls the `search-mesh` provider with `query`, optional `mode`, `count` (1–10, default 5), `freshness` (`day`, `week`, `month`, `year`, or `any`), `domain_filter` (array of up to 20 public domains), `date_after` (`YYYY-MM-DD`), `date_before` (`YYYY-MM-DD`), `country` (ISO 3166-1 alpha-2), and `language` (falling back to `search_lang`). Known unsupported `WebSearchSchema` fields (`ui_lang`, `max_tokens`, `max_tokens_per_page`) are silently ignored by name, while arbitrary unknown parameters are counted as `unknown:<N>` (never logging raw caller key names).
- **Unified `kind: "answer"` + metadata footnote**: When Gemini returns a grounded summary (`synth=native`), or when a non-Gemini engine (`brave`, `anysearch`, `firecrawl`, `searxng`) / summary-less Gemini returns results, Search Mesh synthesizes a summary via `api.runtime.llm.complete({ useUtilityModel: true, purpose: "search-mesh.answer-synthesis" })` (`synth=utility`, `<= 4.5s` within the `30s` total budget). Synthesis validation checks an explicit completed `stopReason` (`"stop"` or `"end_turn"`) and verifies that all numeric `[N]` citation markers are in range `[1..sources.length]` (structural check, not semantic claim verification), then deterministically appends validated academic (`Authors`/`Venue`/`DOI`/`PDF`) or image (`Image`/`Resolution`, or `Source:` when `img_src` is absent) metadata. Both paths return `{ content, citations }` (`kind: "answer"`) with a compact single-line metadata footnote: `[mode=academic(0.92) | engine=firecrawl | synth=utility | trace=firecrawl:ok | sources=5 | dates=2026-08-12..2027-01-01 | took=2480ms]` (omitting optional `dates`, `cached=true`, `ignored=...` when absent) when citation URLs, citation titles, and post-sanitization content fit within the shared `20,000`-char budget. If synthesis fails, times out, lacks an explicit completed stop reason, has missing/out-of-range citations, or exceeds budget, `web_search` safely degrades to `{ results }` (`kind: "results"`), prefixing `[ignored=...]` and academic/image metadata ahead of prose in result snippets so long abstracts cannot truncate them under host normalization.
- **Built-in `web_fetch`**: Retains `mode: "auto"` by default so direct origin inspection catches definitive `404`/`410` responses and HTML login/CAPTCHA walls before escalating thin pages or bot blocks to Firecrawl → AnySearch MCP extract.

## Search

| Mode       | Default backend order                            | Backend routing                                                                                               |
| ---------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `general`  | Gemini → Brave → AnySearch → Firecrawl → SearXNG | Grounded web, Brave web, AnySearch REST general, Firecrawl `web`, SearXNG `general`                           |
| `news`     | Gemini → Firecrawl → Brave → SearXNG             | Recent reporting, Firecrawl `news`, Brave freshness, SearXNG `news`                                           |
| `tech`     | Gemini → AnySearch → Brave → Firecrawl → SearXNG | Docs/GitHub/RFCs, AnySearch parallel `code.doc` + `code.qa`, Brave web, Firecrawl `web`, SearXNG `it`         |
| `academic` | Firecrawl → AnySearch → Gemini → SearXNG         | Firecrawl native `papers` (`primaryId` URLs/arXiv PDF), AnySearch `academic.paper`, Gemini, SearXNG `science` |
| `social`   | Gemini → Brave → AnySearch → Firecrawl → SearXNG | Forums/Reddit/HN, Brave web, AnySearch REST general, Firecrawl `web`, SearXNG `general`                       |
| `images`   | AnySearch → SearXNG → Firecrawl                  | AnySearch `resource.image` (`type: discover`), SearXNG `images`, Firecrawl `images` (no `tbs`)                |

- **`domain_filter`**: Normalized public DNS hostnames (max 20), forwarded via domain instructions (Gemini) and `site:` clauses (Brave, AnySearch, Firecrawl, SearXNG), and strictly verified in post-processing.
- **`date_after` / `date_before`**: Strict `YYYY-MM-DD` (`>= 1970-01-01`, non-inverted). Overrides non-`any` `freshness` (recorded in `ignored_params`). Forwarded via Gemini `timeRangeFilter`, Brave `freshness` (`YYYY-MM-DDtoYYYY-MM-DD`), Firecrawl `tbs` `cdr:1` (`web`/`news`) or `date: { from?, to? }` (`papers`), and SearXNG closest `time_range` (never injecting `after:`/`before:` into SearXNG `q`), with exact post-processing filtering on parseable `published_at`. AnySearch REST and Firecrawl `images` have no native time-range parameters (active `freshness`/`date_after`/`date_before` are recorded in `ignored_params` and surfaced in answer footnotes / fallback snippet prefixes).
- **`country` / `language` (`search_lang`)**: Forwarded to Gemini (prompt hints), Brave (allowlisted `country` and `search_lang`, omitting and recording unsupported values in `ignored_params`), AnySearch REST (`language` as `lang[-TERRITORY]`), Firecrawl (`country` + 2-letter `lang`), and SearXNG (`language` merging `lang-REGION` with `country` when applicable, preserving operator defaults when omitted).

Total end-to-end search budget is `30s` (covering Decision API `<= 1.8s`, credential resolution, engine attempts, and utility synthesis `<= 4.5s`), with per-engine caps: Gemini `6s`, Brave `4s`, AnySearch `6s`, Firecrawl `5s`, SearXNG `10s` (truncated to remaining budget). Successful results are cached for 15 minutes in a 256-entry LRU keyed by query, resolved mode, freshness, count, `domain_filter`, `date_after`, `date_before`, `country`, and `language`.

## Fetch

The `web_fetch` provider adapter accepts a required HTTP(S) `url`, optional internal/adapter `mode` (`auto` by default), `maxChars` (positive integer, default 20,000), and `extractMode` (`markdown` or `text`).

1. **Direct HTTP and local extraction** (up to 10s): SDK DNS pinning + redirect guard + Readability extraction. Definitive `404`/`410`/NXDOMAIN/SSRF rejections end the chain.
2. **Firecrawl scrape** (up to 20s): Markdown with `onlyMainContent: true` and `maxAge: 172800000`.
3. **AnySearch MCP extract** (remaining budget up to 15s): Preserved over Streamable HTTP MCP.
4. **Wall detection**: Classifies confirmed login/paywalls (`auth_required`) and CAPTCHA/challenge shells (`captcha_blocked`) while letting `unresolved_wall` advance the fallback chain.

`fast` runs direct HTTP only. `render` starts with Firecrawl. Total fetch budget is 35 seconds.

## Verify locally

Use Node 24 (at least 24.16) or Node 26 (at least 26.1) with `pnpm@12.15.0`.

```sh
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run typecheck
pnpm test -- --maxWorkers=1 --no-file-parallelism
pnpm run build
pnpm pack --dry-run
```

For a loader check, place the sample config in a fresh private directory as `openclaw.json`, set `gateway.mode` to `local` and `gateway.port` to an unused port, and use the absolute plugin path. Run from the private directory without production credentials.

```sh
env -i PATH="$PATH" HOME="$PWD" OPENCLAW_STATE_DIR="$PWD" openclaw config validate
env -i PATH="$PATH" HOME="$PWD" OPENCLAW_STATE_DIR="$PWD" \
  openclaw plugins info search-mesh --json --runtime |
  jq -e '.plugin.status == "loaded" and
    .plugin.toolNames == [] and
    .plugin.webSearchProviderIds == ["search-mesh"] and
    .plugin.webFetchProviderIds == ["search-mesh"] and
    .diagnostics == []'
```
