# Web Router development

The package name is `openclaw-plugin-web-router`. Keep the plugin ID `web-router`, TypeScript ESM output at `dist/index.js`, and package manager `pnpm@12.15.0`. The release, SDK development and peer dependencies, and OpenClaw package compatibility and build metadata are pinned to OpenClaw 2026.12.21.

## Code map

- `index.ts` registers both SDK providers and the explicit tools. Register provider factories in full and SDK discovery modes. Discovery registers factories and schemas without making requests.
- `src/search.ts` owns search routing, normalization, deadlines and the 15-minute LRU.
- `src/anysearch.ts` owns Streamable HTTP MCP transport, subdomain discovery, batch routing, scoring and extraction.
- `src/fetch.ts` owns the guarded direct fetch, extraction, remote fallback and blocked-page guidance.
- `src/shared.ts` owns config and SecretRef lookup, response size limits, deadline propagation and sanitized failure codes.
- `openclaw.plugin.json` is the config and capability contract. Keep its declarations aligned with runtime registration.

## Verification

Run `pnpm install --frozen-lockfile`, `pnpm run format:check`, `pnpm run typecheck`, `pnpm test --maxWorkers=1 --no-file-parallelism`, `pnpm run build`, and `pnpm pack --dry-run`. The CI matrix runs the install, format, typecheck, serial tests and build on Node 24 and 26. Use the README's isolated loader procedure after SDK or registration changes.

Tests use fixtures, synthetic credentials and mocked HTTP. Preserve independent verification of the SDK's SSRF guard and pipeline routing. Never read production `.env`, send real keys in fixtures, log authorization values, or print upstream errors. Preserve guarded redirects and the public-address checks before vendor extraction. Keep `x_search` outside the plugin. Use an isolated OpenClaw state directory for validation and get authorization before deploying or restarting a Gateway.
