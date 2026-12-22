import test from "node:test";
import assert from "node:assert/strict";
import { HttpHub } from "../src/agent/httpHub.ts";
import { OauthServer, sha256Base64Url } from "../src/agent/oauth.ts";
import { handleMcpRpc } from "../src/agent/mcp.ts";
import { ResultLedger } from "../src/agent/ledger.ts";
import { AGENT_TOOLS } from "../src/agent/catalog.ts";
import { publicEntity, publicPreferences } from "../src/agent/project.ts";
import { parseToolArgs } from "../src/agent/schema.ts";
import { publicSharedItem } from "../src/agent/shared.ts";
import { createZonedDate } from "../src/agent/zonedDate.ts";
import { executeAgentTool } from "../src/agent/execute.ts";
import { createCloudRunner, TIMER_TOOLS } from "../src/agent/cloudRunner.ts";
import { useStudyStore } from "../src/store/useStudyStore.ts";
import { useSharedStore } from "../src/store/useSharedStore.ts";

const origin = "https://studyos-agent.esempio.workers.dev";
const site = { "content-type": "application/json", origin: "https://massimilianociconte.github.io" };
const key = "chiave-di-prova-lunga-abbastanza";
const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
const SECRET = "a".repeat(64);

const makeHub = (extra = {}) => new HttpHub({
  issuer: origin,
  canonical: `${origin}/mcp`,
  secureCookies: true,
  pairMode: "key",
  pairKey: key,
  disconnectedHint: "Apri StudyOS.",
  approvalWaitMs: 50,
  approvalPollMs: 500,
  pollWaitMs: 50,
  allowHost: (host) => host === "studyos-agent.esempio.workers.dev" || host === "127.0.0.1:47321",
  allowOrigin: (value, mcp) => !value || value === "https://massimilianociconte.github.io" || mcp,
  ...extra
});

const ask = (hub, path, options = {}) => hub.handle(new Request(`${origin}${path}`, options));

test("audit: nessun const né required: [] negli schemi degli strumenti", () => {
  const walk = (node, where) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${where}[${index}]`));
      return;
    }
    assert.equal("const" in node, false, `${where} ha const`);
    if (Array.isArray(node.required)) assert.ok(node.required.length > 0, `${where} ha required: []`);
    for (const [k, v] of Object.entries(node)) walk(v, `${where}.${k}`);
  };
  for (const tool of AGENT_TOOLS) walk(tool.inputSchema, tool.name);
});

test("audit: OAuth persiste requests/codes non scaduti dopo un riavvio dell'hub", async () => {
  const hub = makeHub();
  const reg = await (await ask(hub, "/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test", redirect_uris: [redirect] })
  })).json();
  const verifier = "v".repeat(44);
  const query = new URLSearchParams({
    client_id: reg.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: await sha256Base64Url(verifier),
    code_challenge_method: "S256",
    scope: "studyos:read"
  });
  const authRes = await ask(hub, `/authorize?${query}`);
  assert.equal(authRes.status, 200);
  const cookie = (authRes.headers.get("set-cookie") ?? "").split(";")[0];
  const requestId = decodeURIComponent(cookie.split("=")[1]);

  // Riavvio prima della decisione: la richiesta in sospeso resta e arriva al browser.
  const restarted = makeHub();
  restarted.importState(hub.exportState());
  assert.equal(restarted.oauth.pendingConsent(requestId)?.decided, false);

  const tok = (await (await ask(restarted, "/pair", { method: "POST", headers: site, body: JSON.stringify({ code: key }) })).json()).token;
  const decided = await ask(restarted, "/oauth/decide", {
    method: "POST",
    headers: site,
    body: JSON.stringify({ token: tok, requestId, approve: true, scopes: ["studyos:read"] })
  });
  assert.equal(decided.status, 200);

  // Riavvio dopo l'emissione del codice: lo scambio /token funziona ancora.
  const restarted2 = makeHub();
  restarted2.importState(restarted.exportState());
  const waited = await ask(restarted2, "/oauth/wait", { headers: { cookie } });
  assert.match(waited.headers.get("set-cookie") ?? "", /SameSite=Lax;.*Secure/);
  const waitJson = await waited.json();
  assert.equal(waitJson.state, "ready");
  const code = new URL(waitJson.redirectTo).searchParams.get("code");
  const exchanged = await ask(restarted2, "/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: reg.client_id, code, redirect_uri: redirect, code_verifier: verifier }).toString()
  });
  assert.equal(exchanged.status, 200);
});

test("audit: lockout /pair per IP, rate limit /register e /authorize per IP", async () => {
  const hub = makeHub();
  for (let i = 0; i < 8; i += 1) {
    assert.equal((await ask(hub, "/pair", {
      method: "POST",
      headers: { ...site, "cf-connecting-ip": "198.51.100.1" },
      body: JSON.stringify({ code: `err-${i}` })
    })).status, 401);
  }
  assert.equal((await ask(hub, "/pair", {
    method: "POST",
    headers: { ...site, "cf-connecting-ip": "198.51.100.1" },
    body: JSON.stringify({ code: key })
  })).status, 429);
  // Altro IP non è bloccato.
  assert.equal((await ask(hub, "/pair", {
    method: "POST",
    headers: { ...site, "cf-connecting-ip": "198.51.100.2" },
    body: JSON.stringify({ code: key })
  })).status, 200);

  // Rate limit /register per singolo IP non blocca altri IP.
  for (let i = 0; i < 15; i += 1) {
    assert.equal((await ask(hub, "/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
      body: JSON.stringify({ redirect_uris: [redirect], client_name: "Spam" })
    })).status, 201);
  }
  assert.equal((await ask(hub, "/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: "Spam" })
  })).status, 429);
  assert.equal((await ask(hub, "/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.10" },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: "Ok" })
  })).status, 201);
});

test("audit: decide-cloud e /oauth/decide verificano account slug tramite cloud.verify", async () => {
  const verifyCalls = [];
  const hub = makeHub({
    siteUrl: "https://massimilianociconte.github.io/StudyOS/",
    cloud: {
      run: async () => ({ ok: true, data: {} }),
      verify: async (grant) => {
        verifyCalls.push(grant.secret);
        return grant.secret === SECRET
          ? { status: "ok", accountName: "Camilla Rossi", accountSlug: "camilla-rossi" }
          : { status: "ok", accountName: "Altro Utente", accountSlug: "altro-utente" };
      }
    }
  });
  const reg = await (await ask(hub, "/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirect] })
  })).json();
  const q = new URLSearchParams({
    client_id: reg.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: "c".repeat(43),
    code_challenge_method: "S256",
    scope: "studyos:read",
    resource: `${origin}/u/camilla-rossi/mcp`
  });
  const authRes = await ask(hub, `/authorize?${q}`);
  const reqId = decodeURIComponent((authRes.headers.get("set-cookie") ?? "").split(";")[0].split("=")[1]);

  const wrongAcct = await ask(hub, "/oauth/decide-cloud", {
    method: "POST",
    headers: site,
    body: JSON.stringify({ requestId: reqId, approve: true, scopes: ["studyos:read"], cloud: { secret: "b".repeat(64), timeZone: "Europe/Rome" } })
  });
  assert.equal(wrongAcct.status, 403);

  const okAcct = await ask(hub, "/oauth/decide-cloud", {
    method: "POST",
    headers: site,
    body: JSON.stringify({ requestId: reqId, approve: true, scopes: ["studyos:read"], cloud: { secret: SECRET, timeZone: "Europe/Rome" } })
  });
  assert.equal(okAcct.status, 200);
  assert.equal(verifyCalls.length, 2);

  // Stesso controllo su /oauth/decide dal bridge.
  const authRes2 = await ask(hub, `/authorize?${q}`);
  const reqId2 = decodeURIComponent((authRes2.headers.get("set-cookie") ?? "").split(";")[0].split("=")[1]);
  const tok = (await (await ask(hub, "/pair", { method: "POST", headers: site, body: JSON.stringify({ code: key }) })).json()).token;
  const wrongBridge = await ask(hub, "/oauth/decide", {
    method: "POST",
    headers: site,
    body: JSON.stringify({ token: tok, requestId: reqId2, approve: true, scopes: ["studyos:read"], cloud: { secret: "b".repeat(64), timeZone: "Europe/Rome" } })
  });
  assert.equal(wrongBridge.status, 403);
  const okBridge = await ask(hub, "/oauth/decide", {
    method: "POST",
    headers: site,
    body: JSON.stringify({ token: tok, requestId: reqId2, approve: true, scopes: ["studyos:read"], cloud: { secret: SECRET, timeZone: "Europe/Rome" } })
  });
  assert.equal(okBridge.status, 200);
  assert.equal(hub.consents.some((job) => job.requestId === reqId2), false, "dropStaleConsents rimuove la richiesta decisa");
});

test("audit: streaming UTF-8 body cap, JSON malformato 400, cookie malformato, forget non aggiorna lastSeen, CORS/PNA", async () => {
  const hub = makeHub();
  // Caratteri multibyte UTF-8: .length < 262144 ma byteLength > 262144 → 413.
  const multibyte = JSON.stringify({ pad: "€".repeat(95_000) });
  assert.ok(multibyte.length < 262_144);
  assert.ok(new TextEncoder().encode(multibyte).byteLength > 262_144);
  assert.equal((await ask(hub, "/register", { method: "POST", headers: { "content-type": "application/json" }, body: multibyte })).status, 413);

  // JSON malformato → 400 (mai 500).
  assert.equal((await ask(hub, "/pair", { method: "POST", headers: site, body: "{rotto" })).status, 400);
  assert.equal((await ask(hub, "/register", { method: "POST", headers: site, body: "{rotto" })).status, 400);
  assert.equal((await ask(hub, "/token", { method: "POST", headers: { "content-type": "application/json" }, body: "{rotto" })).status, 400);

  // Cookie malformato → mai 500.
  assert.equal((await ask(hub, "/oauth/wait", { headers: { cookie: "studyos_oauth=%E0%A4%A" } })).status, 200);

  // /bridge/forget non imposta connected=true.
  const tok = (await (await ask(hub, "/pair", { method: "POST", headers: site, body: JSON.stringify({ code: key }) })).json()).token;
  assert.equal(hub.connected(), false);
  await ask(hub, "/bridge/forget", { method: "POST", headers: site, body: JSON.stringify({ token: tok, browser: { id: "browser_test_123" } }) });
  assert.equal(hub.connected(), false);

  // Hub pubblico: niente PNA header, preflight filtra header arbitrari.
  const pre = await ask(hub, "/mcp", {
    method: "OPTIONS",
    headers: { origin: "https://claude.ai", "access-control-request-headers": "authorization, x-evil-header, mcp-param-id" }
  });
  assert.equal(pre.headers.get("access-control-allow-private-network"), null);
  assert.match(pre.headers.get("access-control-allow-headers") ?? "", /mcp-param-id/);
  assert.doesNotMatch(pre.headers.get("access-control-allow-headers") ?? "", /x-evil-header/);

  // Hub loopback: PNA header presente.
  const local = new HttpHub({
    issuer: "http://127.0.0.1:47321",
    canonical: "http://127.0.0.1:47321/mcp",
    secureCookies: false,
    pairMode: "code",
    disconnectedHint: "Apri StudyOS.",
    allowHost: () => true,
    allowOrigin: () => true
  });
  const localPre = await local.handle(new Request("http://127.0.0.1:47321/mcp", {
    method: "OPTIONS",
    headers: { origin: "https://massimilianociconte.github.io" }
  }));
  assert.equal(localPre.headers.get("access-control-allow-private-network"), "true");
});

test("audit: publicEntity ricorsivo, NEVER_KEYS, schema date/object, zonedDate setWall NaN, mcp cacheScope/id/svg", async () => {
  const scrubbed = publicEntity({
    id: "x",
    nested: { cover: "secret", ok: 1, arr: [{ dataUrl: "data:x/y;base64,AA", keep: true }, "data:text/plain;base64,BB", "ciao"] }
  });
  assert.deepEqual(scrubbed, { id: "x", nested: { ok: 1, arr: [{ keep: true }, "ciao"] } });

  const prefs = publicPreferences({
    displayName: "Max", weeklyTargetMinutes: 600, degreeCfu: 180, showBarb: true, subjectSort: "name", subjectOrder: ["s1", "s1", "s2"]
  });
  assert.equal(prefs.subjectSort, "name");
  assert.deepEqual(prefs.subjectOrder, ["s1", "s2"]);

  const shared = publicSharedItem(
    { ownerId: "u1", entityType: "note", entityId: "n1", entity: { title: "T", body: { email: "a@b.c", inviteCode: "X", token: "T", secret: "S", endpoint: "E", p256dh: "P", auth: "A", ok: 1 } } },
    [], []
  );
  assert.deepEqual(shared.body, { ok: 1 });

  assert.equal(parseToolArgs({ type: "object", properties: { d: { type: "string", format: "date" } } }, { d: "2026-02-31" }).ok, false);
  assert.equal(parseToolArgs({ type: "object", properties: { d: { type: "string", format: "date" } } }, { d: "2026-02-28" }).ok, true);
  assert.equal(parseToolArgs({ type: "object", properties: { x: { type: ["object", "string"], properties: { a: { type: "string" } } } } }, { x: "ciao" }).ok, true);

  const Zoned = createZonedDate("Europe/Rome");
  const bad = new Zoned(NaN);
  assert.ok(Number.isNaN(bad.setHours(10)));

  const cloudDisc = await handleMcpRpc({ jsonrpc: "2.0", id: 1, method: "server/discover" }, {
    actor: { name: "Test", source: "oauth", scopes: ["studyos:read"] },
    ledger: new ResultLedger(),
    connected: () => true,
    invoke: async () => ({ ok: true, data: {} }),
    cloud: { account: "Max", run: async () => ({ ok: true, data: {} }) }
  });
  assert.equal(cloudDisc.result.cacheScope, "private");

  const badId = await handleMcpRpc({ jsonrpc: "2.0", id: { bad: true }, method: "ping" }, {
    actor: { name: "Test", source: "oauth", scopes: ["studyos:read"] },
    ledger: new ResultLedger(),
    connected: () => true,
    invoke: async () => ({ ok: true, data: {} })
  });
  assert.equal(badId.id, null);
  assert.equal(badId.error.code, -32600);

  const bigNoSvg = await handleMcpRpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "studyos_status", arguments: {} } }, {
    actor: { name: "Test", source: "oauth", scopes: ["studyos:read"] },
    ledger: new ResultLedger(),
    connected: () => true,
    invoke: async () => ({ ok: true, data: { blob: "x".repeat(30_000) } })
  });
  const parsedBig = JSON.parse(bigNoSvg.result.content[0].text);
  assert.equal(parsedBig.ok, false);
  assert.doesNotMatch(parsedBig.error, /SVG/);
});

test("audit: listNotes truncated, updateNote clippedRewrite, deleteGoal, updatePreferences subjectSort/Order", async () => {
  const longBody = "A".repeat(220);
  useStudyStore.setState({
    loading: false, locked: false, persistError: undefined,
    notes: [{ id: "n1", title: "Nota", body: longBody, tags: [], archived: false, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
    goals: [{ id: "g1", title: "G", description: "", category: "study", progress: 0, metric: "%", status: "active", notes: "", tags: [], archived: false, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
    preferences: [{ id: "main", displayName: "Max", weeklyTargetMinutes: 600, degreeCfu: 180, showBarb: true, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" }],
    subjects: []
  });
  useSharedStore.setState({ items: [], given: [], received: [] });

  const listed = await executeAgentTool("studyos_list_notes", {});
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.data.items[0].truncated, ["body"]);

  const clipped = await executeAgentTool("studyos_update_note", { id: "n1", body: `${"A".repeat(180)}…` });
  assert.equal(clipped.ok, false);
  assert.equal(clipped.code, "invalid");

  const deleted = await executeAgentTool("studyos_delete_goal", { id: "g1", confirm: true });
  assert.equal(deleted.ok, true);
  assert.equal(useStudyStore.getState().goals.length, 0);

  const updatedPrefs = await executeAgentTool("studyos_update_preferences", { subjectSort: "exam", subjectOrder: ["s2", "s1", "s2"] });
  assert.equal(updatedPrefs.ok, true);
  assert.equal(updatedPrefs.data.preferences.subjectSort, "exam");
  assert.deepEqual(updatedPrefs.data.preferences.subjectOrder, ["s2", "s1"]);
});

test("audit: cloudRunner merge_subjects in TIMER_TOOLS e gruppo vuoto non forza re-pull completo", async () => {
  assert.equal(TIMER_TOOLS.has("studyos_merge_subjects"), true);
  const pulls = [];
  const runner = createCloudRunner({
    url: "http://cloud.test",
    key: "k",
    fetch: async (url, init) => {
      const fn = String(url).split("/rest/v1/rpc/")[1];
      const body = JSON.parse(init.body);
      if (fn === "studyos_agent_pull") {
        pulls.push({ types: body.p_types, since: body.p_since });
        if (body.p_types?.includes("subject") && !body.p_since) {
          return new Response(JSON.stringify([
            { entity_type: "subject", entity_id: "s1", payload: { id: "s1", name: "Bio", updatedAt: "2026-11-01T10:00:00.000Z" }, deleted: false, updated_at: "2026-11-01T10:00:00.000Z" }
          ]), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  await runner.run({ secret: SECRET, timeZone: "Europe/Rome" }, "studyos_list_subjects", {});
  await runner.run({ secret: SECRET, timeZone: "Europe/Rome" }, "studyos_list_flashcards", {});
  pulls.length = 0;
  await runner.run({ secret: SECRET, timeZone: "Europe/Rome" }, "studyos_list_flashcards", {});
  const subjectPull = pulls.find((p) => p.types?.includes("subject"));
  assert.ok(subjectPull);
  assert.ok(subjectPull.since !== null, "subjects già letto non deve ripartire da since=null");
});
