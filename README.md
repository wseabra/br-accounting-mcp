# BR Accounting MCP (`br-accounting-mcp`)

A **Dino Service Contract v1** microservice for Brazilian PJ accounting & cash-book (*Lançamentos Caixa*) reconciliation — featuring AES-256-GCM encrypted cookie-jar session storage, automatic `Set-Cookie` refresh & periodic keepalive, browser `User-Agent` pinning, fail-loud Zod contract-drift validation, DARF Unificado PDF parsing (`unpdf`), cash-book CRUD, a versioned accounting playbook (`get_playbook`), and a 1-click Firefox WebExtension.

## Features

- **Encrypted Cookie Session + Keepalive**: Stores accounting portal session cookies encrypted at rest with **AES-256-GCM**, persists `Set-Cookie` updates automatically, pins the browser `User-Agent`, and runs an optional background keepalive loop.
- **Fail-Loud Contract Validation**: Validates upstream JSON payloads with Zod and surfaces explicit `CONTRACT DRIFT` errors if upstream schemas change.
- **DARF Unificado PDF Parser**: Downloads tax guide PDFs and extracts structured composition rows (e.g., `1099` INSS and `0561` IRRF) alongside full `rawText`.
- **Versioned Accounting Playbook (`get_playbook`)**: Serves `skill/SKILL.md` directly to any MCP client so accounting reconciliation rules stay in a single source of truth.
- **Optional `READ_ONLY=true` Mode**: Blocks write tools (`create_or_update_cash_entry`, `delete_cash_entry`) at both the manifest and execution layers.
- **1-Click Firefox Extension (`firefox-extension/`)**: Syncs your active browser session (`oauth-token` and `HttpOnly` cookies) directly to your `dino-super-mcp` dashboard endpoint.

## Endpoints (Dino Service Contract v1)

- `GET /health` → `{ "status": "ok", "version": "0.1.0" }`
- `GET /internal/manifest` (header `X-Internal-Token`)
- `POST /internal/tools/:toolName` (header `X-Internal-Token`)
- Web Dashboard (typically proxied via `dino-super-mcp` at `/apps/accounting/`):
  - `GET /api/status`, `GET /api/tools`, `GET /api/audit`
  - `POST /api/session/cookie` — accepts raw `Cookie` header, `Copy as cURL`, or JSON cookie array (+ `userAgent`)
  - `POST /api/session/check` — live session validation
  - `DELETE /api/session` — clears stored cookies

## MCP Tools

- `get_playbook` — returns the versioned accounting reconciliation playbook (`skill/SKILL.md`)
- `session_status`
- `get_month_snapshot` — parallel batch fetch of bank statements, cash entries (`M-1`, `M`, `M+1`), pro-labore, and tax guides
- `get_bank_statements`
- `get_bank_statement_transactions`
- `get_cash_entries`
- `get_prolabore`
- `get_tax_guides`
- `read_tax_guide_pdf`
- `create_or_update_cash_entry` *(disabled when `READ_ONLY=true`)*
- `delete_cash_entry` *(disabled when `READ_ONLY=true`)*

## Quickstart

```bash
cp .env.example .env
# Set ACCOUNTING_BASE_URL, ENCRYPTION_KEY, and INTERNAL_API_TOKEN (and optionally READ_ONLY=true)
docker compose up -d --build
```

Register `http://br-accounting-mcp:3000` with slug `accounting` and `hasDashboard: true` in [`dino-super-mcp`](https://github.com/wseabra/dino-super-mcp).

## Development & Tests (Node.js >= 22.5)

```bash
npm ci
npm run typecheck
npm run build
npm test
```

## License

[MIT](LICENSE)
