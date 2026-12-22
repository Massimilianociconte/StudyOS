// Proxy OAuth 2.0 (PKCE) per Google Calendar: /gcal/exchange, /gcal/refresh, /gcal/revoke.
// Gira sul Worker senza svegliare il Durable Object dell'hub MCP. Il client_secret vive solo nei
// secret di Wrangler e non esce mai verso il browser.
import { PUBLISHED_HOST } from "../src/agent/hubEndpoint";

export interface GcalEnv {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Impostare a "0" in produzione per bloccare origini e redirect URI localhost/127.0.0.1. */
  ALLOW_LOCAL_ORIGINS?: string;
}

const PUBLISHED_ORIGIN = `https://${PUBLISHED_HOST}`;
const PUBLISHED_REDIRECT_URI = `${PUBLISHED_ORIGIN}/StudyOS/gcal-callback.html`;
const LOCAL_REDIRECT_URIS = new Set([
  "http://localhost:5173/gcal-callback.html",
  "http://127.0.0.1:5173/gcal-callback.html",
  "http://localhost:4173/gcal-callback.html",
  "http://127.0.0.1:4173/gcal-callback.html"
]);
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const MAX_BODY_BYTES = 8 * 1024;
const GCAL_TIMEOUT_MS = 10_000;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_MAX_KEYS = 2_000;

const rateBuckets = new Map<string, number[]>();

const allowLocalOrigins = (env?: Pick<GcalEnv, "ALLOW_LOCAL_ORIGINS">): boolean =>
  env?.ALLOW_LOCAL_ORIGINS !== "0";

const isValidLocalOrigin = (origin: string): boolean => {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || url.username || url.password) return false;
  if (url.hostname !== "localhost" && url.hostname !== "127.0.0.1") return false;
  if (url.pathname !== "/" || url.search || url.hash) return false;
  if (url.origin !== origin) return false;
  if (url.port) {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
};

export const isAllowedGcalOrigin = (origin: string | null, env?: Pick<GcalEnv, "ALLOW_LOCAL_ORIGINS">): origin is string => {
  if (!origin) return false;
  if (origin === PUBLISHED_ORIGIN) return true;
  return allowLocalOrigins(env) && isValidLocalOrigin(origin);
};

export const isAllowedRedirectUri = (uri: string, env?: Pick<GcalEnv, "ALLOW_LOCAL_ORIGINS">): boolean =>
  uri === PUBLISHED_REDIRECT_URI || (allowLocalOrigins(env) && LOCAL_REDIRECT_URIS.has(uri));

/** Rate limit leggero per IP e per isolato (finestra scorrevole da 60 s, mappa limitata). */
function checkRateLimit(request: Request, now = Date.now()): boolean {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  if (!ip) return true;
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  for (const [key, timestamps] of rateBuckets) {
    const fresh = timestamps.filter((ts) => ts > cutoff);
    if (fresh.length === 0) rateBuckets.delete(key);
    else if (fresh.length !== timestamps.length) rateBuckets.set(key, fresh);
  }
  const existing = rateBuckets.get(ip) ?? [];
  if (existing.length >= RATE_LIMIT_MAX_REQUESTS) return false;
  if (!rateBuckets.has(ip) && rateBuckets.size >= RATE_LIMIT_MAX_KEYS) {
    const oldestKey = rateBuckets.keys().next().value;
    if (oldestKey !== undefined) rateBuckets.delete(oldestKey);
  }
  existing.push(now);
  rateBuckets.set(ip, existing);
  return true;
}

const corsHeaders = (origin: string): Record<string, string> => ({
  "access-control-allow-origin": origin,
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
  vary: "Origin"
});

const json = (status: number, body: unknown, origin?: string, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(origin ? corsHeaders(origin) : {}),
      ...extraHeaders
    }
  });

/** Legge il corpo in streaming fino a `limit` byte UTF-8; oltre restituisce null senza leggere il resto. */
async function readLimitedUtf8(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const text = await readLimitedUtf8(request, MAX_BODY_BYTES);
  if (text === null) return null;
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isNonEmptyText = (value: unknown, max = 4096): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

const isTimeoutError = (error: unknown): boolean =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

export async function handleGcal(request: Request, env: GcalEnv, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const origin = request.headers.get("origin");
  if (!isAllowedGcalOrigin(origin, env)) {
    return json(403, { error: "origin_not_allowed" });
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return json(405, { error: "method_not_allowed" }, origin);
  }
  if (!checkRateLimit(request)) {
    return json(429, { error: "rate_limited" }, origin, { "retry-after": "60" });
  }

  const clientId = env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return json(503, { error: "not_configured" }, origin);
  }

  const pathname = new URL(request.url).pathname;
  const body = await readJsonBody(request);
  if (!body) {
    return json(400, { error: "invalid_body" }, origin);
  }

  if (pathname === "/gcal/exchange") {
    const code = body.code;
    const codeVerifier = body.code_verifier;
    const redirectUri = body.redirect_uri;
    if (!isNonEmptyText(code, 2048) || !isNonEmptyText(codeVerifier, 256) || !isNonEmptyText(redirectUri, 512)) {
      return json(400, { error: "missing_parameters" }, origin);
    }
    if (!isAllowedRedirectUri(redirectUri, env)) {
      return json(400, { error: "invalid_redirect_uri" }, origin);
    }

    const params = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: codeVerifier,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret
    });

    let upstream: Response;
    try {
      upstream = await fetchImpl(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal: AbortSignal.timeout(GCAL_TIMEOUT_MS)
      });
    } catch (error) {
      return json(isTimeoutError(error) ? 504 : 502, { error: isTimeoutError(error) ? "upstream_timeout" : "upstream_error" }, origin);
    }
    const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    if (!upstream.ok || typeof payload.access_token !== "string") {
      return json(upstream.status === 400 ? 400 : 502, {
        error: typeof payload.error === "string" ? payload.error : "exchange_failed",
        error_description: typeof payload.error_description === "string" ? payload.error_description : undefined
      }, origin);
    }
    return json(200, {
      access_token: payload.access_token,
      refresh_token: typeof payload.refresh_token === "string" ? payload.refresh_token : undefined,
      expires_in: typeof payload.expires_in === "number" ? payload.expires_in : 3600,
      scope: typeof payload.scope === "string" ? payload.scope : undefined,
      token_type: typeof payload.token_type === "string" ? payload.token_type : "Bearer"
    }, origin);
  }

  if (pathname === "/gcal/refresh") {
    const refreshToken = body.refresh_token;
    if (!isNonEmptyText(refreshToken, 2048)) {
      return json(400, { error: "missing_refresh_token" }, origin);
    }

    const params = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret
    });

    let upstream: Response;
    try {
      upstream = await fetchImpl(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal: AbortSignal.timeout(GCAL_TIMEOUT_MS)
      });
    } catch (error) {
      return json(isTimeoutError(error) ? 504 : 502, { error: isTimeoutError(error) ? "upstream_timeout" : "upstream_error" }, origin);
    }
    const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    if (!upstream.ok || typeof payload.access_token !== "string") {
      const code = typeof payload.error === "string" ? payload.error : "refresh_failed";
      return json(code === "invalid_grant" ? 401 : 502, {
        error: code,
        error_description: typeof payload.error_description === "string" ? payload.error_description : undefined
      }, origin);
    }
    return json(200, {
      access_token: payload.access_token,
      refresh_token: typeof payload.refresh_token === "string" ? payload.refresh_token : undefined,
      expires_in: typeof payload.expires_in === "number" ? payload.expires_in : 3600,
      scope: typeof payload.scope === "string" ? payload.scope : undefined,
      token_type: typeof payload.token_type === "string" ? payload.token_type : "Bearer"
    }, origin);
  }

  if (pathname === "/gcal/revoke") {
    const token = body.token;
    if (!isNonEmptyText(token, 2048)) {
      return json(400, { error: "missing_token" }, origin);
    }
    const params = new URLSearchParams({ token });
    let upstream: Response;
    try {
      upstream = await fetchImpl(GOOGLE_REVOKE_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal: AbortSignal.timeout(GCAL_TIMEOUT_MS)
      });
    } catch (error) {
      return json(isTimeoutError(error) ? 504 : 502, { revoked: false, error: isTimeoutError(error) ? "upstream_timeout" : "revoke_failed" }, origin);
    }
    await upstream.body?.cancel();
    if (!upstream.ok) {
      return json(upstream.status === 400 ? 400 : 502, { revoked: false, error: "revoke_failed" }, origin);
    }
    return json(200, { revoked: true }, origin);
  }

  return json(404, { error: "not_found" }, origin);
}
