# OpenClaw Search Mesh

Search Mesh is a TypeScript ESM plugin for OpenClaw **2026.12.27**. The `compat.pluginApi` range `>=2026.12.27` declares the minimum supported plugin API version. It routes public web search and page extraction through multiple backends via OpenClaw's built-in `web_search` and `web_fetch` provider contracts.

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

Each key is optional. The plugin accepts OpenClaw SecretRefs (`env`, `file`, `exec`, `store`) or a string. Prefer SecretRefs or environment variables for production. Set environment variables through your existing secret injection process. The plugin uses the matching environment variable when the config key is absent or the SecretRef cannot resolve. A backend with no key records `missing_credential` in the trace.

| Plugin config key | Purpose or default                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `geminiApiKey`    | `GEMINI_API_KEY`                                                                                                                           |
| `anySearchApiKey` | `ANYSEARCH_API_KEY`                                                                                                                        |
| `firecrawlApiKey` | `FIRECRAWL_API_KEY`                                                                                                                        |
| `geminiModel`     | `gemini-2.5-flash`. Provide the model ID without the `models/` prefix.                                                                     |
| `searxngUrl`      | `https://searxng.ai-planet.knative.weii.cloud/search?format=json`. An operator-controlled HTTP(S) endpoint accepting SearXNG JSON queries. |

The plugin registers only the official `web_search` and `web_fetch` providers (`search-mesh`), with no separate plugin-prefixed tools. `x_search` continues to be supplied independently by `@openclaw/xai`.

### SDK behavior in 2026.12.27

- The built-in `web_search` calls the selected `search-mesh` provider and normalizes the result into the core response schema. The provider supports `query`, `count` (1–10, default 5), `freshness` (`day`, `week`, `month`, `year`, or `any`), `domain_filter` (array of up to 20 public domains), `date_after` (`YYYY-MM-DD`), `date_before` (`YYYY-MM-DD`), `country` (ISO 3166-1 alpha-2), and `language` (falling back to `search_lang` when `language` is absent or invalid). Known unsupported `WebSearchSchema` fields (`ui_lang`, `max_tokens`, `max_tokens_per_page`) are silently ignored by name, while arbitrary unknown parameters are counted as `unknown:<N>` (never logging raw caller key names) in provider diagnostics and plugin debug logs.
- When Gemini succeeds with a grounded summary, every grounding citation URL is bounded (`<= 4,096` raw characters before cleanup) and its cleaned final URL (after stripping fragments and tracking parameters) is valid `http(s)` `<= 2,048` characters (matching OpenClaw core normalization), no source is dropped by active filters (`domain_filter`, `date_after`, `date_before`), and the combined length of all citation URLs plus the conservative post-sanitization upper bound for the full answer prose and trailing footnote fits within OpenClaw's shared `20,000`-character output budget, the `web_search` provider returns `{ content, citations }` (without a `results` key) so OpenClaw normalizes it as `kind: "answer"`, preserving the grounded summary, citations, and a compact trailing footnote (`[engine=gemini | trace=...]`, plus `ignored=...` when any parameter was ignored). When falling back to AnySearch, Firecrawl, or SearXNG, or when Gemini returns no summary, drops any invalid/overlong/filtered citation, or exceeds the shared `20,000`-character budget (including sanitization expansion headroom), it returns `{ results }` so OpenClaw normalizes it as `kind: "results"` (or falls back to the next engine when no valid citations remain).
- The built-in `web_fetch` makes a core HTTP request before it considers the configured provider and only forwards `url`, `extractMode`, and `maxChars` (`mode` is an adapter/internal parameter not exposed by the core tool). Because OpenClaw 2026.12.27 core invokes the fallback provider on non-2xx responses before inspecting the origin body and without passing the origin status or body, the `search-mesh` adapter retains `mode: "auto"` by default so direct origin inspection still catches definitive `404`/`410` responses and HTML login/CAPTCHA walls before escalating thin pages or bot blocks to Firecrawl → AnySearch. For `extractMode: "text"`, the provider uses the SDK Markdown-to-text conversion before applying `maxChars`. Native errors carry the status, reason, and fixed `next_action` guidance when present (such as `auth_required` or `captcha_blocked`); note that OpenClaw core catches provider exceptions on some partial-HTML fallback paths, so core does not guarantee `next_action` surfaces to the end user in every path.

## Search

The `web_search` provider accepts `query`, optional `count` (1–10, default 5), `freshness` (`day`, `week`, `month`, `year`, or `any`, default `any`), `domain_filter` (array of public domains), `date_after` (`YYYY-MM-DD`), `date_before` (`YYYY-MM-DD`), `country` (2-letter ISO country code), and `language` (falling back to `search_lang` when `language` is absent or invalid). Additional built-in schema parameters (`ui_lang`, `max_tokens`, `max_tokens_per_page`) and unknown fields are silently ignored rather than rejected.

- **`domain_filter`**: Each entry is normalized (optional `http(s)://` origin stripped, lowercased, trailing dot and leading `www.` stripped), deduplicated, and validated as a public DNS hostname (max 20 entries; rejects IPs, private/local hosts, paths, credentials, whitespace, and query operators). Empty arrays are treated as no filter. Forwarded via domain instructions (Gemini) and `site:` clauses (AnySearch, Firecrawl, SearXNG), and strictly verified against each result URL hostname in post-processing.
- **`date_after` / `date_before`**: Strict `YYYY-MM-DD` calendar dates (`>= 1970-01-01`). Inverted ranges (`date_after > date_before`) are rejected. When supplied alongside a non-`any` `freshness`, explicit date bounds take precedence and `freshness` is silently ignored and recorded in `ignored_params`. Forwarded via Gemini `timeRangeFilter` + prompt constraints, Firecrawl `tbs` (`cdr:1,cd_min:...,cd_max:...`), and `after:`/`before:` operators (AnySearch, SearXNG), with post-processing filtering on parseable `published_at` dates.
- **`country` / `language` (`search_lang`)**: Forwarded to Gemini via prompt instructions, to Firecrawl `/v2/search` via native `country` and 2-letter `lang` fields (silently ignoring unsupported values), and to SearXNG via its native `language` query parameter (normalizing locale tags and only overriding when a valid language is supplied, preserving any operator-configured default `language` in `searxngUrl`; `country` is silently ignored). AnySearch does not support `country` or `language` and silently ignores both without mutating the query string. All engines log `engine_used`, `fallback_trace`, and allowlisted `ignored_params` (with arbitrary unknown keys counted as `unknown:<N>`) to the plugin debug log without secrets.

| Mode       | Backend order                            | Backend routing                                                                                          |
| ---------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `general`  | Gemini → AnySearch → Firecrawl → SearXNG | Standard search, Firecrawl web and SearXNG general                                                       |
| `news`     | Gemini → AnySearch → Firecrawl → SearXNG | Recent reporting with dates, `general.realtime`, Firecrawl news and SearXNG news                         |
| `tech`     | Gemini → AnySearch → Firecrawl → SearXNG | Official docs, GitHub, RFCs and Stack Overflow, AnySearch `code`, Firecrawl developer and SearXNG IT     |
| `academic` | Gemini → AnySearch → Firecrawl → SearXNG | Peer-reviewed work, arXiv, PubMed and DOIs, AnySearch `academic`, Firecrawl research and SearXNG science |
| `social`   | Gemini → AnySearch → Firecrawl → SearXNG | Reddit, Hacker News and forums, AnySearch `social_media`, then web/general                               |
| `images`   | Firecrawl → AnySearch → SearXNG          | Firecrawl images, AnySearch `resource` and SearXNG images                                                |

Gemini uses Google Search grounding and extracts source chunks and grounding support snippets. Gemini and AnySearch get a freshness hint (or date-range filter). Firecrawl receives `tbs` and SearXNG receives `time_range` (or `after:`/`before:` query operators). AnySearch connects via Streamable HTTP JSON-RPC, handles JSON and SSE responses, and uses the vendor's client header. General calls `search` directly. News also calls `search` directly with `domain: "general"` and `sub_domain: "general.realtime"`. Tech, academic, social, and images first call `get_sub_domains` and cache nonempty discoveries for 24 hours. Search Mesh preserves subdomain descriptions and parameter declarations. It skips subdomains whose descriptions or schemas require inputs it cannot verify. A negated prerequisite such as `no additional parameters required` exempts only that phrase. Any adjacent positive requirement still applies. Image search tries the next engine when discovery yields no eligible image route. Required queries must explicitly accept free text, and required counts must accept numeric input. Unverified formats, enums and extra required parameters make a route ineligible. Explicitly optional parameters may be omitted. It batches two or three eligible subdomains, uses a single eligible subdomain when available, and falls back to a standard search when discovery produces no eligible route. Search Mesh submits available request IDs through free background `score` calls with an independent 5-second deadline.

Network, timeout, authentication, quota and empty-result failures advance the chain. SearXNG gets up to 12 seconds for cold starts within the 30-second total budget. The process keeps successful results for 15 minutes in a 256-entry LRU keyed by query, mode, freshness, count, `domain_filter`, `date_after`, `date_before`, `country`, and `language`. Results are deduplicated by normalized URL and truncated to count.

## Fetch

The `web_fetch` provider adapter accepts a required HTTP(S) `url`, optional internal/adapter `mode` (`auto` by default, keeping direct origin termination and HTML wall checks before escalating to Firecrawl → AnySearch; the built-in core `web_fetch` tool does not expose `mode`), `maxChars` (a positive integer, default 20,000), and `extractMode` (`markdown` or `text`).

1. **Direct HTTP and local extraction**. Up to 10 seconds. The OpenClaw SDK pins DNS and checks redirects. Readability extracts HTML into lightweight Markdown. A 200 response with at least 200 characters of usable body returns directly. A thin SPA shell, access error, timeout or extraction failure can progress to Firecrawl. A definitive 404, 410, NXDOMAIN or SSRF rejection ends the chain. Public pages with readable text can include sign-in or CAPTCHA references.
2. **Firecrawl scrape**. Up to 20 seconds, requesting Markdown with `onlyMainContent: true` and `maxAge: 172800000` (48 hours). A definitive DNS failure reported by Firecrawl ends the chain. Temporary failures can proceed to AnySearch.
3. **AnySearch extract**. Uses the time remaining in the chain, up to 15 seconds.
4. **Wall detection**. A login or paywall yields `auth_required` and a CAPTCHA yields `captcha_blocked`. Search Mesh checks for explicit requests to authenticate or complete a challenge alongside substantive article text. Account and security guides remain readable. Unresolved wall signals produce an `unresolved_wall` tier failure, which lets the normal fallback chain continue. Direct HTML form inspection scans up to 200 KiB and skips inactive markup and code examples. Explicit `form` attributes select an active form by exact ID, including forward references. Controls with an unmatched explicit ID carry no authentication evidence. Clear wall-only responses stop routing even when they include lengthy explanations or come back with HTTP 200. Challenge shells require corroborating active signals. Mixed extractor output is scanned left to right. The opening Markdown or HTML delimiter determines the matching boundary, so separate code examples cannot consume the prose between them. Markdown examples and non-executable HTML script data supply neither prose nor challenge evidence. For direct HTML, the inert-filtered Readability article supplies prose scoring. Complete remote HTML is scored from inert-filtered text within the existing response limit. Both keep structural checks on the bounded raw prefix. Wall classification folds whitespace while retaining paragraph breaks and checks shell markers and waiting titles line by line, including for whitespace-heavy responses. Cloudflare Ray ID labels can appear in Markdown bold or wrap before their colon. HTML indentation retains its ordinary whitespace semantics. Markdown list prefixes are removed before both prose scoring and gate instruction checks. An explicit CAPTCHA instruction in an extractor title can confirm a thin blocked response. A generic or provider-branded waiting title and a lone provider marker remain unresolved without corroboration. Substantive articles remain readable even with a challenge-like title. Search Mesh does not launch a browser or attempt CAPTCHA bypass.

`fast` runs direct HTTP only. `render` starts with Firecrawl. The total budget is 35 seconds. Search Mesh rejects embedded URL credentials, loopback, private, link-local and metadata addresses. Remote services receive only the validated public URL and enforce network policy on their own connections. Configured backend credentials go only to their respective HTTPS endpoints, with credentialed HTTP redirects disabled. Search Mesh emits fixed failure codes instead of upstream errors and wraps page and search output as untrusted external content.

## Verify locally

Use Node 24 (at least 24.16) or Node 26 (at least 26.1) with `pnpm@12.15.0`.

```sh
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run typecheck
pnpm test --maxWorkers=1 --no-file-parallelism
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
