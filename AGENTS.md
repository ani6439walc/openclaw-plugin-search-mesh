# Search Mesh development

The package name is `openclaw-plugin-search-mesh`. Keep the plugin ID `search-mesh`, TypeScript ESM output at `dist/index.js`, and package manager `pnpm@12.15.0`. The release, SDK development and peer dependencies, and OpenClaw build metadata are pinned to OpenClaw 2026.12.21. The `compat.pluginApi` range `>=2026.12.21` declares the minimum supported API version. When configuring an existing Gateway, merge `search-mesh` into `plugins.allow` and preserve the other plugin IDs.

## Code map

- `index.ts` registers both SDK providers and the explicit tools. Register provider factories in full and SDK discovery modes. Discovery registers factories and schemas without making requests.
- `src/search.ts` owns search routing, normalization, deadlines and the 15-minute LRU.
- `src/anysearch.ts` owns Streamable HTTP MCP transport, subdomain discovery, batch routing, scoring and extraction.
- `src/fetch.ts` owns the guarded direct fetch, extraction, remote fallback and blocked-page guidance.
- `src/shared.ts` owns config and SecretRef lookup, response size limits, deadline propagation and sanitized failure codes.
- `openclaw.plugin.json` is the config and capability contract. Keep its declarations aligned with runtime registration.

## Routing and SDK contracts

- AnySearch general search calls `search` directly. News also calls `search` directly with `domain: "general"` and `sub_domain: "general.realtime"`. Tech, academic, social, and images first discover subdomains. Read the vendor Markdown `params` column as well as supported aliases. Cache only nonempty discoveries and check the description and each required parameter declaration before routing. A negated prerequisite only exempts its own phrase, including declarations such as `no additional parameters required`. An image route with unknown requirements moves to the next eligible route or engine. Allow free text or numeric counts only when the declaration accepts those inputs. Skip unknown formats, enums and extra required parameters.
- The native `web_search` adapter also supports `freshness: "year"`. The explicit tool publishes `day | week | month | any`.
- The native `web_fetch` adapter uses the SDK Markdown-to-text helper before truncating `extractMode: "text"` output. Native errors carry a status and reason. Preserve structured failure objects and `next_action` on the explicit `search_mesh_fetch` tool. Require a confirmed wall before stopping fallback. Treat `unresolved_wall` as a recoverable tier failure. Evaluate gate instructions and challenge shells against substantive article text across direct and remote responses, including HTTP 200. Project mixed Markdown and HTML left to right. The first opening delimiter owns its block, so markup inside Markdown examples stays literal and raw HTML shields Markdown delimiters. Use the inert-filtered Readability article for direct prose scoring. For complete remote HTML, collect inert-filtered text through the existing response limit. Keep structural checks on the bounded HTML prefix for both. Preserve HTML whitespace and indentation semantics. Normalize Markdown list prefixes once before scoring prose and checking gate instructions. Fold projected whitespace once while retaining paragraph breaks, then match shell evidence on individual lines, including in titles. Match the Cloudflare Ray ID label through its colon, allowing one line break before the colon and supporting Markdown bold labels. Require independent active signals for a challenge shell. Consider explicit CAPTCHA instructions in extractor titles after the prose check and preserve conflict handling. Treat lone weak markers and generic or branded waiting titles as unresolved on thin pages. Keep the HTML scan bounded, skip inert blocks, and resolve explicit form IDs case-sensitively before considering enclosing forms.

## Verification

Run `pnpm install --frozen-lockfile`, `pnpm run format:check`, `pnpm run typecheck`, `pnpm test --maxWorkers=1 --no-file-parallelism`, `pnpm run build`, and `pnpm pack --dry-run`. The CI matrix runs the install, format, typecheck, serial tests and build on Node 24 and 26. Use the README's isolated loader procedure after SDK or registration changes.

Tests use fixtures, synthetic credentials and mocked HTTP. Preserve independent verification of the SDK's SSRF guard and pipeline routing. Never read production `.env`, send real keys in fixtures, log authorization values, or print upstream errors. Preserve guarded redirects and the public-address checks before vendor extraction. Keep `x_search` outside the plugin. Use an isolated OpenClaw state directory for validation and get authorization before deploying or restarting a Gateway.
