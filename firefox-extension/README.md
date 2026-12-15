# Firefox Extension — BR Accounting → Dino MCP

Sends your authenticated accounting portal session (`oauth-token` and `HttpOnly` cookies) directly to your `br-accounting-mcp` instance (e.g., `https://mcp.example.com/apps/accounting` or `http://localhost:3003`) in **one click**, without opening DevTools.

## How It Works

1. Reads `HttpOnly` cookies for your configured accounting portal URL via `browser.cookies.getAll()`.
2. Sends the cookie payload (and `navigator.userAgent`) with `X-Dashboard-Password` to `/api/session/cookie` on your configured Dino / BR Accounting MCP URL.
3. The server encrypts the cookies with AES-256-GCM, validates them live against `/api/plataforma/dadosempresa/get`, and displays the company status in the popup.

> Your portal URL, server URL, and dashboard password are stored locally in `browser.storage.local` and are never committed to the repository.

## Temporary Installation (Testing)

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click **Load Temporary Add-on...** and select `manifest.json` in this directory.
3. Click the extension icon, open Settings (`⚙`), enter your accounting portal URL (e.g., `https://app.accounting.example.com`), your `br-accounting-mcp` URL (e.g., `https://mcp.example.com/apps/accounting`), and `DASHBOARD_PASSWORD`, and save.
4. Grant host permissions when prompted, log into your accounting portal, and click **Enviar Sessão para o Dino**.

## Permanent Installation

Package the extension into an `.xpi` archive:

```bash
./build-xpi.sh
```

- **Firefox Release**: Sign the `.xpi` as **Unlisted (On your own)** via [Mozilla Add-ons Developer Hub](https://addons.mozilla.org/developers/addon/submit/distribution), then drag the signed `.xpi` into Firefox.
- **Firefox Developer Edition / Nightly**: Set `xpinstall.signatures.required = false` in `about:config` and drag `accounting-dino-sync.xpi` directly into the browser.
