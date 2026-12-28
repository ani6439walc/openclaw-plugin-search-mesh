# OpenClaw Search Mesh

Search Mesh is a TypeScript ESM plugin for OpenClaw **2026.12.21**. The `compat.pluginApi` range `>=2026.12.21` declares the minimum supported plugin API version. It routes public web search and page extraction through multiple backends.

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
      "search": { "provider": "search-mesh" },
      "fetch": { "provider": "search-mesh" }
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

The plugin owns two provider registrations and two explicit tools. `x_search` continues to be supplied independently by `@openclaw/xai`.

### SDK behavior in 2026.12.21

- The built-in `web_search` calls the selected provider and normalizes the result. The provider accepts the built-in `freshness: "year"` and passes a year filter or hint to every backend. Its tool schema omits `mode`, and the normalizer projects search results into the core response schema. Call `search_mesh_search` to select a mode and receive `engine_used`, `fallback_trace`, and Gemini's optional `summary`.
- The built-in `web_fetch` makes a core HTTP request before it considers the configured provider. It calls that provider as an extraction fallback and normalizes successful results to the core response schema. For `extractMode: "text"`, the provider uses the SDK Markdown-to-text conversion before applying `maxChars`. Native errors carry the status and reason. The explicit tool retains the `next_action` guidance. Call `search_mesh_fetch` to select the starting tier and receive the structured status and trace. Set tool policy for these explicit tool names wherever access needs to be restricted.

## Search

`search_mesh_search` takes a required `query`, optional `mode` (default `general`), `count` (1–10, default 5), and `freshness` (`day`, `week`, `month`, or `any`, default `any`).

| Mode       | Backend order                            | Backend routing                                                                                          |
| ---------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `general`  | Gemini → AnySearch → Firecrawl → SearXNG | Standard search, Firecrawl web and SearXNG general                                                       |
| `news`     | Gemini → AnySearch → Firecrawl → SearXNG | Recent reporting with dates, `general.realtime`, Firecrawl news and SearXNG news                         |
| `tech`     | Gemini → AnySearch → Firecrawl → SearXNG | Official docs, GitHub, RFCs and Stack Overflow, AnySearch `code`, Firecrawl developer and SearXNG IT     |
| `academic` | Gemini → AnySearch → Firecrawl → SearXNG | Peer-reviewed work, arXiv, PubMed and DOIs, AnySearch `academic`, Firecrawl research and SearXNG science |
| `social`   | Gemini → AnySearch → Firecrawl → SearXNG | Reddit, Hacker News and forums, AnySearch `social_media`, then web/general                               |
| `images`   | Firecrawl → AnySearch → SearXNG          | Firecrawl images, AnySearch `resource` and SearXNG images                                                |

Gemini uses Google Search grounding and extracts source chunks and grounding support snippets. Gemini and AnySearch get a freshness hint. Firecrawl receives `tbs` and SearXNG receives `time_range`. AnySearch connects via Streamable HTTP JSON-RPC, handles JSON and SSE responses, and uses the vendor's client header. General calls `search` directly. News also calls `search` directly with `domain: "general"` and `sub_domain: "general.realtime"`. Tech, academic, social, and images first call `get_sub_domains` and cache nonempty discoveries for 24 hours. Search Mesh preserves subdomain descriptions and parameter declarations. It skips subdomains whose descriptions or schemas require inputs it cannot verify. A negated prerequisite such as `no additional parameters required` exempts only that phrase. Any adjacent positive requirement still applies. Image search tries the next engine when discovery yields no eligible image route. Required queries must explicitly accept free text, and required counts must accept numeric input. Unverified formats, enums and extra required parameters make a route ineligible. Explicitly optional parameters may be omitted. It batches two or three eligible subdomains, uses a single eligible subdomain when available, and falls back to a standard search when discovery produces no eligible route. Search Mesh submits available request IDs through free background `score` calls with an independent 5-second deadline.

Network, timeout, authentication, quota and empty-result failures advance the chain. SearXNG gets up to 12 seconds for cold starts within the 30-second total budget. The process keeps successful results for 15 minutes in a 256-entry LRU keyed by query, mode, freshness and count. Results are deduplicated by normalized URL and truncated to count.

The explicit tool returns `{ engine_used, fallback_trace, results, summary? }`. Each result contains `title`, `url`, `snippet`, and optionally `published_at`. When the chain exhausts, `engine_used` is null and `results` is empty.

## Fetch

`search_mesh_fetch` takes a required HTTP(S) `url`, optional `mode` (`auto` by default), and `maxChars` (a positive integer, default 20,000).

1. **Direct HTTP and local extraction**. Up to 10 seconds. The OpenClaw SDK pins DNS and checks redirects. Readability extracts HTML into lightweight Markdown. A 200 response with at least 200 characters of usable body returns directly. A thin SPA shell, access error, timeout or extraction failure can progress to Firecrawl. A definitive 404, 410, NXDOMAIN or SSRF rejection ends the chain. Public pages with readable text can include sign-in or CAPTCHA references.
2. **Firecrawl scrape**. Up to 20 seconds, requesting Markdown with `onlyMainContent: true` and `maxAge: 172800000` (48 hours). A definitive DNS failure reported by Firecrawl ends the chain. Temporary failures can proceed to AnySearch.
3. **AnySearch extract**. Uses the time remaining in the chain, up to 15 seconds.
4. **Structured guidance**. A login or paywall returns `auth_required` and asks the caller to use the user's logged-in `openclaw` browser profile. A CAPTCHA returns `captcha_blocked` and tells the caller to report the block. Search Mesh checks for explicit requests to authenticate or complete a challenge alongside substantive article text. Account and security guides remain readable. Unresolved wall signals produce an `unresolved_wall` tier failure, which lets the normal fallback chain continue. Direct HTML form inspection scans up to 200 KiB and skips inactive markup and code examples. Explicit `form` attributes select an active form by exact ID, including forward references. Controls with an unmatched explicit ID carry no authentication evidence. Clear wall-only responses stop routing even when they include lengthy explanations or come back with HTTP 200. Challenge shells require corroborating active signals. Mixed extractor output is scanned left to right. The opening Markdown or HTML delimiter determines the matching boundary, so separate code examples cannot consume the prose between them. Markdown examples and non-executable HTML script data supply neither prose nor challenge evidence. For direct HTML, the inert-filtered Readability article supplies prose scoring. Complete remote HTML is scored from inert-filtered text within the existing response limit. Both keep structural checks on the bounded raw prefix. Wall classification folds whitespace while retaining paragraph breaks and checks shell markers and waiting titles line by line, including for whitespace-heavy responses. Cloudflare Ray ID labels can appear in Markdown bold or wrap before their colon. HTML indentation retains its ordinary whitespace semantics. Markdown list prefixes are removed before both prose scoring and gate instruction checks. An explicit CAPTCHA instruction in an extractor title can confirm a thin blocked response. A generic or provider-branded waiting title and a lone provider marker remain unresolved without corroboration. Substantive articles remain readable even with a challenge-like title. Search Mesh does not launch a browser or attempt CAPTCHA bypass.

`fast` runs direct HTTP only. `render` starts with Firecrawl. The total budget is 35 seconds. A successful response includes `status: "ok"`, `engine_used`, `url`, `finalUrl`, `http_status`, `title`, `text`, `truncated`, and `fallback_trace`. Failures include `status`, `reason`, `url` and `fallback_trace`, with `next_action` for identified walls.

Search Mesh rejects embedded URL credentials, loopback, private, link-local and metadata addresses. Remote services receive only the validated public URL and enforce network policy on their own connections. Configured backend credentials go only to their respective HTTPS endpoints, with credentialed HTTP redirects disabled. Search Mesh emits fixed failure codes instead of upstream errors and wraps page and search output as untrusted external content.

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
    .plugin.webSearchProviderIds == ["search-mesh"] and
    .plugin.webFetchProviderIds == ["search-mesh"] and
    .diagnostics == []'
```
