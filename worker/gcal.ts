// Proxy OAuth 2.0 (PKCE) per Google Calendar: /gcal/exchange, /gcal/refresh, /gcal/revoke.
// Gira sul Worker senza svegliare il Durable Object dell'hub MCP. Il client_secret vive solo nei
// secret di Wrangler e non esce mai verso il browser.
import { PUBLISHED_HOST } from "../src/agent/hubEndpoint";

export interface GcalEnv {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}

const PUBLISHED_ORIGIN = `https://${PUBLISHED_HOST}`;
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
const ALLOWED_REDIRECT_URIS = new Set([
  `${PUBLISHED_ORIGIN}/StudyOS/gcal-callback.html`,
  "http://localhost:5173/gcal-callback.html",
  "http://127.0.0.1:5173/gcal-callback.html"
]);
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const MAX_BODY_BYTES = 8 * 1024;

export const isAllowedGcalOrigin = (origin: string | null): origin is string => {
  if (!origin) return false;
  return origin === PUBLISHED_ORIGIN || LOCAL_ORIGIN.test(origin);
};

export const isAllowedRedirectUri = (uri: string): boolean => ALLOWED_REDIRECT_URIS.has(uri);

const corsHeaders = (origin: string): Record<string, string> => ({
  "access-control-allow-origin": origin,
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
  vary: "Origin"
});

const json = (status: number, body: unknown, origin?: string) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...(origin ? corsHeaders(origin) : {})
    }
  });

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!request.body) return {};
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const isNonEmptyText = (value: unknown, max = 4096): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

export async function handleGcal(request: Request, env: GcalEnv, fetchImpl: typeof fetch = fetch): Promise<Response> {
  const origin = request.headers.get("origin");
  if (!isAllowedGcalOrigin(origin)) {
    return json(403, { error: "origin_not_allowed" });
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (request.method !== "POST") {
    return json(405, { error: "method_not_allowed" }, origin);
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
    if (!isAllowedRedirectUri(redirectUri)) {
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

    const upstream = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });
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

    const upstream = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString()
    });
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
    await fetchImpl(GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: params.toString()
    }).catch(() => undefined);
    return json(200, { revoked: true }, origin);
  }

  return json(404, { error: "not_found" }, origin);
}
