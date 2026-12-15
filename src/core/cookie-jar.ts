export type CookieJar = Record<string, string>;

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function sanitizeSingleLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function parseCookiePairs(raw: string): CookieJar {
  const cleaned = sanitizeSingleLine(raw).replace(/^cookie\s*:\s*/i, "");
  const jar: CookieJar = {};
  for (const part of cleaned.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!COOKIE_NAME_RE.test(name)) continue;
    jar[name] = val;
  }
  return jar;
}

function tryExtractFromCurl(input: string): string | null {
  if (!/\bcurl\b/i.test(input)) return null;
  // Matches: -b '...', --cookie '...', -H 'cookie: ...', -H "Cookie: ..."
  const patterns = [
    /(?:^|\s)(?:-b|--cookie)\s+'([^']+)'/i,
    /(?:^|\s)(?:-b|--cookie)\s+"([^"]+)"/i,
    /-H\s+'cookie\s*:\s*([^']+)'/i,
    /-H\s+"cookie\s*:\s*([^"]+)"/i,
  ];
  for (const re of patterns) {
    const match = input.match(re);
    if (match?.[1]) {
      return match[1];
    }
  }
  return null;
}

export function extractUserAgentFromCurl(input: string): string | null {
  if (!/\bcurl\b/i.test(input)) return null;
  const patterns = [
    /-H\s+'user-agent\s*:\s*([^']+)'/i,
    /-H\s+"user-agent\s*:\s*([^"]+)"/i,
    /(?:^|\s)(?:-A|--user-agent)\s+'([^']+)'/i,
    /(?:^|\s)(?:-A|--user-agent)\s+"([^"]+)"/i,
  ];
  for (const re of patterns) {
    const match = input.match(re);
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }
  return null;
}

function tryParseJsonCookies(input: string, allowedDomain?: string): CookieJar | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { cookies?: unknown }).cookies)
        ? (parsed as { cookies: unknown[] }).cookies
        : null;

    if (list) {
      const jar: CookieJar = {};
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const rec = item as { name?: unknown; value?: unknown; domain?: unknown };
        if (typeof rec.name !== "string" || typeof rec.value !== "string") continue;
        if (allowedDomain && typeof rec.domain === "string" && rec.domain.trim() !== "") {
          const cleanCookieDom = rec.domain.trim().toLowerCase().replace(/^\.+/, "");
          const cleanAllowed = allowedDomain.trim().toLowerCase().replace(/^\.+/, "");
          const matches =
            cleanAllowed === cleanCookieDom ||
            cleanAllowed.endsWith(`.${cleanCookieDom}`) ||
            cleanCookieDom.endsWith(`.${cleanAllowed}`);
          if (!matches) continue;
        }
        const name = rec.name.trim();
        if (COOKIE_NAME_RE.test(name)) {
          jar[name] = rec.value;
        }
      }
      return jar;
    }

    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const jar: CookieJar = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string" && COOKIE_NAME_RE.test(k.trim())) {
          jar[k.trim()] = v;
        }
      }
      if (Object.keys(jar).length > 0) return jar;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parses an accounting portal login cookie input in any of these formats:
 * - Raw Cookie header value: `JSESSIONID=abc; foo=bar`
 * - Prefixed header: `Cookie: JSESSIONID=abc; foo=bar`
 * - Chrome DevTools "Copy as cURL" command containing `-b '...'` or `-H 'cookie: ...'`
 * - JSON cookie array (e.g., Cookie-Editor export or Playwright storageState)
 */
export function parseCookieInput(input: string, allowedDomain?: string): CookieJar {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("Cookie de entrada está vazio.");
  }

  const fromJson = tryParseJsonCookies(trimmed, allowedDomain);
  if (fromJson && Object.keys(fromJson).length > 0) {
    return fromJson;
  }

  const fromCurl = tryExtractFromCurl(trimmed);
  const jar = parseCookiePairs(fromCurl ?? trimmed);

  if (Object.keys(jar).length === 0) {
    throw new Error(
      "Nenhum cookie válido encontrado. Cole o valor do header Cookie (ex: nome=valor; outro=valor), o comando cURL do DevTools ou um array JSON de cookies.",
    );
  }

  return jar;
}

export function serializeCookieHeader(jar: CookieJar): string {
  return Object.entries(jar)
    .filter(([name, value]) => COOKIE_NAME_RE.test(name) && value !== undefined)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

export function mergeSetCookieHeaders(
  existing: CookieJar,
  setCookieHeaders: string[],
): { jar: CookieJar; changed: boolean } {
  const next: CookieJar = { ...existing };
  let changed = false;

  for (const header of setCookieHeaders) {
    if (!header) continue;
    const segments = header.split(";").map((s) => s.trim());
    const first = segments[0];
    if (!first) continue;
    const eqIdx = first.indexOf("=");
    if (eqIdx <= 0) continue;

    const name = first.slice(0, eqIdx).trim();
    const value = first.slice(eqIdx + 1).trim();
    if (!COOKIE_NAME_RE.test(name)) continue;

    const attrs = segments.slice(1).map((s) => s.toLowerCase());
    const maxAgeZero = attrs.some((a) => a === "max-age=0" || a.startsWith("max-age=-"));
    const expiredAttr = attrs.find((a) => a.startsWith("expires="));
    let isPastExpires = false;
    if (expiredAttr) {
      const parsedDate = Date.parse(expiredAttr.slice("expires=".length).trim());
      if (!Number.isNaN(parsedDate) && parsedDate <= Date.now()) {
        isPastExpires = true;
      }
    }

    if (maxAgeZero || isPastExpires || value === "") {
      if (name in next) {
        delete next[name];
        changed = true;
      }
    } else if (next[name] !== value) {
      next[name] = value;
      changed = true;
    }
  }

  return { jar: next, changed };
}

export function listCookieNames(jar: CookieJar): string[] {
  return Object.keys(jar).sort();
}
