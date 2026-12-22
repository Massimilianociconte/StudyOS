// Ponte HTTP di StudyOS. Lo stesso codice gira sul programma locale e sull'hub pubblico.
// Non legge IndexedDB: consegna le azioni al browser collegato e conserva solo token (in hash) e esiti.
import {
  BROWSER_FORGET_MS,
  accountKey as accountKeyOf,
  accountLabel,
  chooseAccount,
  cloudMcpPath,
  cloudPathOf,
  listAccounts,
  parseBrowserInfo,
  type AccountChoice,
  type AccountView,
  type BridgeBrowser
} from "./accounts";
import { AGENT_MCP_PATH, AGENT_PROTOCOL_VERSIONS, AGENT_SERVER_VERSION } from "./constants";
import { toolSummary } from "./catalog";
import { choosePoller, siteFromOrigin, type BridgeSite } from "./hubEndpoint";
import { ResultLedger } from "./ledger";
import { handleMcpRpc } from "./mcp";
import { OauthServer, randomToken, sha256Base64Url, timingSafeEqual, type CloudGrantRecord, type PersistedOauth } from "./oauth";
import type { AgentActor, AgentCallResult } from "./types";
import type { CloudRunner } from "./cloudRunner";
import { isTimeZone } from "./zonedDate";

const BODY_LIMIT = 262_144;
const PUBLISHED_FRESH_MS = 45_000;
/** Un'azione che il browser non ha ritirato entro questo tempo non parte più: niente esecuzioni a sorpresa ore dopo. */
const STALE_CALL_MS = 120_000;
/** Il lastSeen di un browser si salva al più una volta al giorno: serve solo a dimenticare i browser spariti. */
const SEEN_SAVE_MS = 24 * 60 * 60_000;
/** Collegamento del browser: 8 tentativi sbagliati negli ultimi 10 minuti bloccano /pair per quell'IP finché non escono dalla finestra. */
const PAIR_WINDOW_MS = 10 * 60_000;
const PAIR_MAX_FAILURES = 8;
/** Limiti di frequenza per IP su endpoint pubblici (finestra scorrevole, Map limitate). */
const MAX_RATE_IPS = 256;
const RATE_WINDOW_MS = 60_000;
const REGISTER_RATE_MAX = 15;
const AUTHORIZE_RATE_MAX = 30;
const MAX_BRIDGE_TOKENS = 200;

const isPendingResult = (result: AgentCallResult | undefined) => Boolean(result?.ok && result.data.status === "pending_approval");

const rpcId = (message: unknown) => {
  if (!message || typeof message !== "object" || !("id" in message)) return null;
  return (message as { id?: unknown }).id ?? null;
};

const metaProtocolVersion = (message: unknown) => {
  if (!message || typeof message !== "object") return null;
  const params = (message as { params?: unknown }).params;
  if (!params || typeof params !== "object") return null;
  const meta = (params as { _meta?: unknown })._meta;
  if (!meta || typeof meta !== "object") return null;
  const value = (meta as Record<string, unknown>)["io.modelcontextprotocol/protocolVersion"];
  return typeof value === "string" ? value : null;
};

const bodyMethod = (message: unknown) => {
  if (!message || typeof message !== "object") return null;
  const method = (message as { method?: unknown }).method;
  return typeof method === "string" ? method : null;
};

/** Valore che Mcp-Name deve riportare: params.name (tools/call, prompts/get) o params.uri (resources/read). */
const bodyName = (message: unknown) => {
  if (!message || typeof message !== "object") return null;
  const params = (message as { params?: unknown }).params;
  if (!params || typeof params !== "object") return null;
  const { name, uri } = params as { name?: unknown; uri?: unknown };
  if (typeof name === "string") return name;
  return typeof uri === "string" ? uri : null;
};

/** Le intestazioni MCP con caratteri non ASCII arrivano come =?base64?…?= */
const decodeHeaderValue = (value: string) => {
  const match = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(value);
  if (!match) return value;
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(match[1]), (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
};

const protocolVersion = (request: Request, message: unknown) => request.headers.get("mcp-protocol-version") ?? metaProtocolVersion(message);

/** null = la richiesta può proseguire. Le versioni 2026 rifiutano header e versioni incoerenti prima del metodo. */
const protocolStatus = (request: Request, message: unknown): { status: number; body: Record<string, unknown> } | null => {
  const headerVersion = request.headers.get("mcp-protocol-version");
  const fromMeta = metaProtocolVersion(message);
  const id = rpcId(message);
  const error = (status: number, code: number, messageText: string, data?: unknown) => ({
    status,
    body: {
      jsonrpc: "2.0",
      id,
      error: data === undefined ? { code, message: messageText } : { code, message: messageText, data }
    }
  });
  if (headerVersion && fromMeta && headerVersion !== fromMeta) {
    return error(400, -32020, "MCP-Protocol-Version non coincide con il corpo della richiesta.");
  }
  const headerMethod = request.headers.get("mcp-method");
  const method = bodyMethod(message);
  if (headerMethod && method && headerMethod !== method) {
    return error(400, -32020, "Mcp-Method non coincide con il metodo JSON-RPC.");
  }
  const headerName = request.headers.get("mcp-name");
  const name = bodyName(message);
  if (headerName && name !== null && decodeHeaderValue(headerName) !== name) {
    return error(400, -32020, "Mcp-Name non coincide con il nome nel corpo della richiesta.");
  }
  const version = headerVersion ?? fromMeta;
  if (version && !(AGENT_PROTOCOL_VERSIONS as readonly string[]).includes(version)) {
    return error(400, -32022, "Unsupported protocol version", { supported: [...AGENT_PROTOCOL_VERSIONS], requested: version });
  }
  return null;
};

export interface BridgeTokenRecord {
  tokenHash: string;
  browserId: string;
  account: string;
  createdAt: number;
}

export interface HubSnapshot {
  issuer: string;
  bridgeToken: string;
  serviceToken: string;
  oauth: PersistedOauth;
  ledger: Array<{ id: string; at: number; result: AgentCallResult }>;
  /** Errori negli ultimi 10 minuti e fine del blocco: scritti per gli stati di prima, letti solo se manca `pairFailureTimes`. */
  pairFailures: number;
  pairLockedUntil: number;
  /** Istanti dei tentativi di collegamento sbagliati ancora nella finestra di 10 minuti (bucket predefinito/legacy). */
  pairFailureTimes?: number[];
  /** Errori di /pair per IP client (finestra scorrevole, limitati). */
  pairFailureByIp?: Array<{ ip: string; times: number[] }>;
  /** Browser collegati con il nome del loro account (assente negli snapshot di prima). */
  browsers?: BridgeBrowser[];
  /** Token unici per browser (solo hash SHA-256). */
  bridgeTokens?: BridgeTokenRecord[];
}

export interface HttpHubOptions {
  issuer: string;
  canonical: string;
  secureCookies: boolean;
  allowHost: (host: string) => boolean;
  allowOrigin: (origin: string | undefined, mcp: boolean) => boolean;
  /** `code`: codice da terminale, un solo uso. `key`: chiave stabile dell'hub pubblico. */
  pairMode: "code" | "key";
  pairKey?: string;
  disconnectedHint: string;
  now?: () => number;
  approvalWaitMs?: number;
  pollWaitMs?: number;
  /** Quanto studyos_approval_status aspetta una conferma ancora aperta prima di rispondere. */
  approvalPollMs?: number;
  persist?: () => Promise<void>;
  /**
   * Connettore remoto di ogni account (/u/<nome>/mcp): esegue gli strumenti sui dati cloud con
   * l'app chiusa. Assente = solo il connettore principale, che passa dal browser.
   */
  cloud?: Pick<CloudRunner, "run"> & Partial<Pick<CloudRunner, "verify">>;
  /**
   * Pagina di StudyOS dove si conferma un connettore remoto con l'accesso all'account (`#collega=<id>`),
   * da qualsiasi dispositivo, anche senza un browser collegato all'hub. Assente = solo dall'app collegata.
   */
  siteUrl?: string;
}

interface CallJob {
  type: "call";
  id: string;
  name: string;
  args: Record<string, unknown>;
  actor: AgentActor;
  summary: string;
  queuedAt: number;
  /** accountKey dell'account che deve eseguirla: la ritira solo un suo browser. */
  account: string;
}

interface ConsentJob {
  type: "consent";
  requestId: string;
  clientName: string;
  scopes: string[];
  redirectHost: string;
  /** Connettore remoto: la richiesta va solo ai browser di questo account (accountKey). */
  account?: string;
  /** Nome dell'account da mostrare nella richiesta. */
  accountName?: string;
  /** true = con «Consenti» l'app crea il permesso cloud e lo manda con la decisione. */
  cloud?: boolean;
}

type Job = CallJob | ConsentJob;

interface Waiter {
  site: BridgeSite;
  account: string;
  /** Chiave proprietaria del waiter per legare pendingJobOwner in /bridge/result. */
  owner: string;
  active: boolean;
  resolve: (job: Job | null) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

type BridgeAuth =
  | { kind: "legacy" }
  | { kind: "browser"; record: BridgeTokenRecord };

const BASE_ALLOWED_HEADERS = [
  "authorization",
  "content-type",
  "accept",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
  "mcp-session-id",
  "last-event-id"
] as const;

const emptyOauth = (): PersistedOauth => ({ clients: [], access: [], refresh: [] });

/** Segreto di un browser come lo dà l'hub: 32 byte casuali in base64url (43 caratteri, 256 bit). */
const isBrowserSecret = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Codice da confrontare tra la pagina di /authorize e la conferma in StudyOS («K7Q-4M2»): dice che
 * la richiesta è quella appena avviata da chi conferma. Non è un segreto, solo un controllo a vista.
 */
export const consentCode = (requestId: string) => {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let hash = 2166136261;
  for (let index = 0; index < requestId.length; index += 1) {
    hash ^= requestId.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  let out = "";
  for (let index = 0; index < 6; index += 1) {
    out += alphabet[hash % alphabet.length];
    hash = Math.floor(hash / alphabet.length) ^ Math.imul(hash, 31) >>> 0;
    hash >>>= 0;
  }
  return `${out.slice(0, 3)}-${out.slice(3)}`;
};

/** Slug dell'indirizzo di un connettore remoto (`/u/<slug>/mcp`), "" se non lo è. */
const cloudSlugOf = (resource: string) => {
  try {
    return cloudPathOf(new URL(resource).pathname)?.slug ?? "";
  } catch {
    return "";
  }
};

/** Id di una richiesta di consenso come lo emette OauthServer (randomToken(18)). */
const isRequestId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(value);

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[char] ?? char);

export class HttpHub {
  readonly oauth: OauthServer;
  readonly ledger = new ResultLedger();
  bridgeToken: string;
  serviceToken: string;
  private readonly options: HttpHubOptions;
  private readonly now: () => number;
  private readonly approvalWaitMs: number;
  private readonly pollWaitMs: number;
  private readonly approvalPollMs: number;
  private pairCode = "";
  private pairExpires = 0;
  /** Tentativi sbagliati di /pair per IP client (finestra di 10 minuti, Map limitata). */
  private pairFailureByIp = new Map<string, number[]>();
  /** Rate limiting per IP su /register e /authorize (Map limitate). */
  private registerHits = new Map<string, number[]>();
  private authorizeHits = new Map<string, number[]>();
  /** Token unici per browser (chiave: hash SHA-256). */
  private readonly bridgeTokens = new Map<string, BridgeTokenRecord>();
  /** Proprietario (browserId o token:<hash>) di ogni azione consegnata e non ancora conclusa. */
  private readonly pendingJobOwner = new Map<string, string>();
  private readonly calls: CallJob[] = [];
  private readonly consents: ConsentJob[] = [];
  private readonly finishers = new Map<string, (result: AgentCallResult) => void>();
  /** Azioni non ancora concluse dal browser, anche dopo che l'agente ha ricevuto pending_approval. */
  private readonly open = new Set<string>();
  private readonly watchers = new Map<string, Set<(result: AgentCallResult) => void>>();
  private readonly waiters: Waiter[] = [];
  private readonly browsers = new Map<string, BridgeBrowser>();
  private readonly savedSeen = new Map<string, number>();
  private lastSeen = 0;
  private publishedSeen = 0;
  private gate: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(options: HttpHubOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    // Sotto i 60 s: è il timeout predefinito dell'SDK MCP TypeScript (Claude Desktop, Cursor) e di Codex.
    this.approvalWaitMs = options.approvalWaitMs ?? 45_000;
    this.pollWaitMs = options.pollWaitMs ?? 20_000;
    this.approvalPollMs = options.approvalPollMs ?? 40_000;
    this.oauth = new OauthServer(options.canonical, this.now);
    this.bridgeToken = randomToken(32);
    this.serviceToken = randomToken(32);
  }

  exportState(): HubSnapshot {
    const defaultIp = this.defaultClientIp();
    const defaultFailures = this.recentPairFailures(defaultIp);
    const pairFailureByIp: Array<{ ip: string; times: number[] }> = [];
    for (const [ip] of this.pairFailureByIp) {
      const times = this.recentPairFailures(ip);
      if (times.length) pairFailureByIp.push({ ip, times: [...times] });
    }
    return {
      issuer: this.options.issuer,
      bridgeToken: this.bridgeToken,
      serviceToken: this.serviceToken,
      oauth: this.oauth.dump(),
      ledger: this.ledger.exportState(this.now()),
      pairFailures: defaultFailures.length,
      pairLockedUntil: this.pairLockedUntil(defaultIp),
      pairFailureTimes: [...defaultFailures],
      pairFailureByIp,
      browsers: [...this.browsers.values()].filter((browser) => !browser.legacy).map((browser) => ({ ...browser })),
      bridgeTokens: [...this.bridgeTokens.values()].map((record) => ({ ...record }))
    };
  }

  importState(state: HubSnapshot) {
    if (state.bridgeToken && state.serviceToken) {
      this.bridgeToken = state.bridgeToken;
      this.serviceToken = state.serviceToken;
    }
    this.oauth.load(state.oauth ?? emptyOauth());
    this.ledger.importState(Array.isArray(state.ledger) ? state.ledger : []);
    this.pairFailureByIp.clear();
    const defaultIp = this.defaultClientIp();
    if (Array.isArray(state.pairFailureByIp) && state.pairFailureByIp.length > 0) {
      for (const entry of state.pairFailureByIp.slice(-MAX_RATE_IPS)) {
        if (!entry || typeof entry.ip !== "string" || !Array.isArray(entry.times)) continue;
        const times = entry.times.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-PAIR_MAX_FAILURES);
        if (times.length) this.pairFailureByIp.set(entry.ip, times);
      }
    } else if (Array.isArray(state.pairFailureTimes)) {
      const times = state.pairFailureTimes.filter((at): at is number => typeof at === "number" && Number.isFinite(at)).slice(-PAIR_MAX_FAILURES);
      if (times.length) this.pairFailureByIp.set(defaultIp, times);
    } else {
      // Stato di prima: un blocco ancora attivo dura fino alla sua scadenza, il contatore vecchio no.
      const lockedUntil = typeof state.pairLockedUntil === "number" ? state.pairLockedUntil : 0;
      if (lockedUntil > this.now()) {
        this.pairFailureByIp.set(defaultIp, Array.from({ length: PAIR_MAX_FAILURES }, () => lockedUntil - PAIR_WINDOW_MS));
      }
    }
    this.browsers.clear();
    this.savedSeen.clear();
    for (const raw of Array.isArray(state.browsers) ? state.browsers : []) {
      const info = raw && typeof raw === "object" ? parseBrowserInfo({ id: raw.id, name: raw.label }) : null;
      if (!info || typeof raw.lastSeen !== "number" || this.now() - raw.lastSeen > BROWSER_FORGET_MS) continue;
      const label = info.name ?? "";
      this.browsers.set(info.id, {
        id: info.id,
        key: accountKeyOf(label),
        label,
        site: raw.site === "published" ? "published" : "local",
        lastSeen: raw.lastSeen
      });
      this.savedSeen.set(info.id, raw.lastSeen);
    }
    this.bridgeTokens.clear();
    for (const raw of (Array.isArray(state.bridgeTokens) ? state.bridgeTokens : []).slice(-MAX_BRIDGE_TOKENS)) {
      if (!raw || typeof raw.tokenHash !== "string" || !raw.tokenHash) continue;
      this.bridgeTokens.set(raw.tokenHash, {
        tokenHash: raw.tokenHash,
        browserId: typeof raw.browserId === "string" ? raw.browserId : "",
        account: typeof raw.account === "string" ? raw.account : "",
        createdAt: typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : this.now()
      });
    }
    this.consents.length = 0;
    for (const pending of this.oauth.listPendingRequests(this.now())) {
      const job: ConsentJob = {
        type: "consent",
        requestId: pending.requestId,
        clientName: pending.clientName,
        scopes: pending.scopes,
        redirectHost: pending.redirectHost
      };
      if (this.oauth.isCloudResource(pending.resource)) {
        const target = this.cloudAccountOrSlug(pending.resource);
        if (target.ok) Object.assign(job, { account: target.key, accountName: accountLabel(target.name), cloud: true });
      }
      this.consents.push(job);
    }
    this.pendingJobOwner.clear();
    this.dirty = false;
  }

  armPairCode(code: string, expiresAt: number) {
    this.pairCode = code;
    this.pairExpires = expiresAt;
  }

  private defaultClientIp() {
    return this.options.pairMode === "key" || this.options.issuer.startsWith("https://") ? "unknown" : "local";
  }

  /** Solo `cf-connecting-ip` su hub pubblici (mai `x-forwarded-for`), `"local"` in locale. */
  private clientIp(request: Request) {
    const header = request.headers.get("cf-connecting-ip")?.trim();
    if (header) return header.slice(0, 128);
    return this.defaultClientIp();
  }

  private setBounded<T>(map: Map<string, T>, key: string, value: T, limit = MAX_RATE_IPS) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    while (map.size > limit) map.delete(map.keys().next().value as string);
  }

  private pruneWindowMap(map: Map<string, number[]>, windowMs: number) {
    const since = this.now() - windowMs;
    for (const [ip, times] of map) {
      const kept = times.filter((at) => at > since);
      if (kept.length) map.set(ip, kept);
      else map.delete(ip);
    }
  }

  private allowRate(map: Map<string, number[]>, ip: string, max: number, windowMs = RATE_WINDOW_MS) {
    this.pruneWindowMap(map, windowMs);
    const since = this.now() - windowMs;
    const recent = (map.get(ip) ?? []).filter((at) => at > since);
    if (recent.length >= max) {
      this.setBounded(map, ip, recent);
      return false;
    }
    recent.push(this.now());
    this.setBounded(map, ip, recent);
    return true;
  }

  /** Tentativi sbagliati ancora nella finestra di 10 minuti per un IP (i più vecchi si dimenticano). */
  private recentPairFailures(ip: string) {
    const since = this.now() - PAIR_WINDOW_MS;
    const kept = (this.pairFailureByIp.get(ip) ?? []).filter((at) => at > since);
    if (kept.length) this.pairFailureByIp.set(ip, kept);
    else this.pairFailureByIp.delete(ip);
    return kept;
  }

  /** Fine del blocco in corso per quell'IP, 0 se non c'è: quando il più vecchio degli errori esce dalla finestra. */
  private pairLockedUntil(ip: string) {
    const recent = this.recentPairFailures(ip);
    return recent.length >= PAIR_MAX_FAILURES ? recent[recent.length - PAIR_MAX_FAILURES] + PAIR_WINDOW_MS : 0;
  }

  takeDirty() {
    const dirty = this.dirty;
    this.dirty = false;
    return dirty;
  }

  connected() {
    return this.now() - this.lastSeen < PUBLISHED_FRESH_MS;
  }

  /** Account dei browser collegati, uno per nome. */
  accounts(): AccountView[] {
    return listAccounts(this.browsers.values(), this.now(), PUBLISHED_FRESH_MS);
  }

  private accountConnected(account: string) {
    const now = this.now();
    for (const browser of this.browsers.values()) {
      if (browser.key === account && now - browser.lastSeen < PUBLISHED_FRESH_MS) return true;
    }
    return false;
  }

  private publishedFresh(account: string) {
    const now = this.now();
    for (const browser of this.browsers.values()) {
      if (browser.key === account && browser.site === "published" && now - browser.lastSeen < PUBLISHED_FRESH_MS) return true;
    }
    return false;
  }

  /**
   * Registra il browser che chiede lavoro e restituisce il suo account. Un'app di prima senza
   * dichiarazione vale come account senza nome. true in `save` = lo snapshot va riscritto.
   */
  private touchBrowser(value: unknown, site: BridgeSite): { account: string; save: boolean } {
    const now = this.now();
    let save = false;
    for (const [id, browser] of this.browsers) {
      if (now - browser.lastSeen <= BROWSER_FORGET_MS) continue;
      this.browsers.delete(id);
      this.savedSeen.delete(id);
      save ||= !browser.legacy;
    }
    const info = parseBrowserInfo(value);
    if (!info) {
      const id = `legacy-${site}`;
      this.browsers.set(id, { id, key: "", label: "", site, lastSeen: now, legacy: true });
      return { account: "", save };
    }
    const known = this.browsers.get(info.id);
    const label = info.name ?? known?.label ?? "";
    const key = accountKeyOf(label);
    const renamed = !known || known.label !== label || known.site !== site;
    this.browsers.set(info.id, { id: info.id, key, label, site, lastSeen: now });
    if (renamed || now - (this.savedSeen.get(info.id) ?? 0) > SEEN_SAVE_MS) {
      this.savedSeen.set(info.id, now);
      save = true;
    }
    return { account: key, save };
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const host = request.headers.get("host") ?? url.host;
    const mcp = url.pathname === AGENT_MCP_PATH || url.pathname === "/" || cloudPathOf(url.pathname) !== null;
    if (host.toLowerCase() !== url.host.toLowerCase() || !this.options.allowHost(host)) {
      return this.json(421, { error: "Host non ammesso." });
    }
    const origin = request.headers.get("origin") ?? undefined;
    if (origin && !this.options.allowOrigin(origin, mcp)) {
      return this.withCors(request, this.json(403, { error: "Origine non ammessa." }), mcp);
    }
    if (request.method === "OPTIONS") return this.preflight(request, mcp);

    try {
      const response = await this.route(request, url, origin);
      if (mcp) this.traceMcp(request, response);
      return this.withCors(request, response, mcp);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message === "payload") return this.withCors(request, this.json(413, { error: "Richiesta troppo grande." }), mcp);
      if (message === "bad_json") return this.withCors(request, this.json(400, { error: "JSON non valido." }), mcp);
      return this.withCors(request, this.json(500, { error: "Errore interno." }), mcp);
    }
  }

  private async route(request: Request, url: URL, origin: string | undefined): Promise<Response> {
    if (request.method === "GET" && url.pathname === "/health") {
      return this.json(200, {
        ok: true,
        service: "studyos-agent",
        version: AGENT_SERVER_VERSION,
        bridgeConnected: this.connected(),
        publicOrigin: this.options.issuer.startsWith("https://") ? this.options.issuer : null,
        mcp: this.options.canonical,
        cloud: Boolean(this.options.cloud)
      });
    }
    const cloudMetadata = url.pathname.startsWith("/.well-known/oauth-protected-resource/u/")
      ? cloudPathOf(url.pathname.slice("/.well-known/oauth-protected-resource".length))
      : null;
    if (request.method === "GET" && cloudMetadata && this.options.cloud) {
      return this.json(200, {
        resource: `${this.options.issuer}${cloudMcpPath(cloudMetadata.slug)}`,
        authorization_servers: [this.options.issuer],
        scopes_supported: ["studyos:read", "studyos:write", "offline_access"],
        bearer_methods_supported: ["header"]
      });
    }
    if (request.method === "GET" && (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp")) {
      // RFC 9728: il documento alla radice descrive la radice, quello con /mcp descrive /mcp.
      return this.json(200, {
        resource: url.pathname.endsWith("/mcp") ? this.options.canonical : this.options.issuer,
        authorization_servers: [this.options.issuer],
        scopes_supported: ["studyos:read", "studyos:write", "offline_access"],
        bearer_methods_supported: ["header"]
      });
    }
    if (request.method === "GET" && (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration")) {
      return this.json(200, this.metadata());
    }
    if (request.method === "POST" && url.pathname === "/register") {
      return this.exclusive(async () => {
        if (!this.allowRate(this.registerHits, this.clientIp(request), REGISTER_RATE_MAX)) {
          return this.json(429, { error: "Troppe registrazioni da questo indirizzo. Attendi un minuto." });
        }
        const created = this.oauth.register(await this.readJson(request));
        if (!created.ok) return this.json(created.status, { error: created.error });
        await this.markDirty();
        return this.json(201, {
          client_id: created.client.clientId,
          client_id_issued_at: Math.floor(Date.parse(created.client.createdAt) / 1000),
          client_name: created.client.clientName,
          redirect_uris: created.client.redirectUris,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"]
        });
      });
    }
    if (request.method === "GET" && url.pathname === "/authorize") {
      return this.exclusive(async () => {
        if (!this.allowRate(this.authorizeHits, this.clientIp(request), AUTHORIZE_RATE_MAX)) {
          return this.html(429, this.messagePage("Troppe richieste di accesso da questo indirizzo. Attendi un minuto."));
        }
        const begun = this.oauth.beginAuthorization(url.searchParams);
        // Il consenso nuovo può aver preso il posto di uno vecchio dello stesso client: fuori dalla coda.
        this.dropStaleConsents();
        if (!begun.ok) return this.html(400, this.messagePage(begun.description));
        const job: ConsentJob = { type: "consent", requestId: begun.requestId, clientName: begun.clientName, scopes: begun.scopes, redirectHost: begun.redirectHost };
        if (this.oauth.isCloudResource(begun.resource)) {
          // Connettore remoto: la richiesta va ai browser collegati dell'account scritto nell'indirizzo
          // e si conferma anche dal sito di StudyOS con l'accesso all'account (siteUrl), da qualsiasi
          // dispositivo. Un nome che l'hub non ha visto non è un errore: lo controlla l'app che conferma.
          const target = this.cloudAccountOrSlug(begun.resource);
          if (!this.options.cloud || !target.ok) {
            this.oauth.dropRequest(begun.requestId);
            return this.html(this.options.cloud ? 404 : 501, this.messagePage(target.ok
              ? "Il connettore remoto non è attivo su questo hub: mancano STUDYOS_SUPABASE_URL e STUDYOS_SUPABASE_KEY."
              : target.error));
          }
          Object.assign(job, { account: target.key, accountName: accountLabel(target.name), cloud: true });
        }
        this.consents.push(job);
        this.claim();
        await this.markDirty();
        const secure = this.options.secureCookies ? "; Secure" : "";
        const cloud = job.cloud ? { requestId: begun.requestId, code: consentCode(begun.requestId) } : undefined;
        return this.html(200, this.authorizePage(begun.clientName, job.accountName, cloud), {
          "set-cookie": `studyos_oauth=${encodeURIComponent(begun.requestId)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(this.oauth.requestTtl(begun.resource) / 1000)}${secure}`
        });
      });
    }
    // Consenso di un connettore remoto dal sito di StudyOS (#collega=<id>): dettagli da mostrare.
    // Niente redirect_uri né state: solo nome del client, host di ritorno, account e codice da confrontare.
    if (request.method === "GET" && url.pathname === "/oauth/request") {
      const requestId = url.searchParams.get("id") ?? "";
      const pending = isRequestId(requestId) ? this.oauth.pendingConsent(requestId) : null;
      if (!pending || !this.oauth.isCloudResource(pending.resource) || !this.options.cloud) {
        return this.json(404, { error: "Richiesta di collegamento scaduta o non trovata. Ripeti il collegamento dall'assistente." });
      }
      const target = this.cloudAccountOrSlug(pending.resource);
      const slug = cloudSlugOf(pending.resource);
      return this.json(200, {
        clientName: pending.clientName,
        redirectHost: pending.redirectHost,
        scopes: pending.scopes,
        account: target.ok ? accountLabel(target.name) : slug,
        accountSlug: slug,
        code: consentCode(requestId),
        expiresAt: new Date(pending.expiresAt).toISOString(),
        decided: pending.decided
      });
    }
    // Decisione presa sul sito: con «Consenti» il permesso cloud appena creato dall'account che ha fatto
    // l'accesso. Il permesso stesso è la prova: l'hub lo prova sul database prima di emettere il codice
    // (fuori dalla coda dell'hub, che serve anche i browser collegati), poi decide.
    if (request.method === "POST" && url.pathname === "/oauth/decide-cloud") {
      const body = (await this.readJson(request)) as { requestId?: unknown; approve?: unknown; scopes?: unknown; cloud?: unknown };
      const requestId = isRequestId(body?.requestId) ? body.requestId : "";
      const pending = requestId ? this.oauth.pendingConsent(requestId) : null;
      if (!pending || !this.oauth.isCloudResource(pending.resource) || !this.options.cloud) {
        return this.json(404, { error: "Richiesta di collegamento scaduta o non trovata. Ripeti il collegamento dall'assistente." });
      }
      if (pending.decided) return this.json(409, { error: "Questa richiesta è già stata decisa.", continueUrl: this.continueUrl() });
      const approve = body.approve === true;
      let cloud: CloudGrantRecord | undefined;
      if (approve) {
        const verified = await this.verifyCloudGrant(body.cloud, pending.resource);
        if (!verified.ok) return this.json(verified.status, { error: verified.error });
        cloud = verified.cloud;
      }
      const scopes = Array.isArray(body.scopes) ? body.scopes.filter((scope): scope is string => typeof scope === "string") : [];
      return this.exclusive(async () => {
        const decided = this.oauth.decide(requestId, approve, scopes, undefined, cloud);
        if (!decided.ok) return this.json(400, { error: decided.error });
        this.dropStaleConsents();
        await this.markDirty();
        return this.json(200, { ok: true, continueUrl: this.continueUrl() });
      });
    }
    // Ritorno dal sito di StudyOS nella stessa finestra di /authorize (cookie): al client, con il codice.
    if (request.method === "GET" && url.pathname === "/authorize/continue") {
      const requestId = this.cookie(request, "studyos_oauth");
      const result = requestId ? this.oauth.resultFor(requestId) : null;
      if (result?.state === "ready") {
        return new Response(null, { status: 302, headers: { location: result.redirectTo, "cache-control": "no-store", "set-cookie": this.clearOauthCookie() } });
      }
      if (result?.state === "pending") {
        // Tornati senza decidere (per esempio «Indietro»): la stessa pagina, che continua ad aspettare.
        const pending = this.oauth.pendingConsent(requestId);
        const cloud = Boolean(pending && this.oauth.isCloudResource(pending.resource));
        const target = pending && cloud ? this.cloudAccountOrSlug(pending.resource) : null;
        return this.html(200, this.authorizePage(pending?.clientName ?? "L'assistente", target?.ok ? accountLabel(target.name) : undefined, cloud ? { requestId, code: consentCode(requestId) } : undefined));
      }
      // Confermato da un altro dispositivo o browser: la pagina da cui è partito si aggiorna da sola.
      return this.html(200, this.messagePage("Fatto. Torna nell'app dell'assistente da cui hai avviato il collegamento: si completa da solo. Se la pagina lì è chiusa, ripeti il collegamento."));
    }
    if (request.method === "GET" && url.pathname === "/oauth/wait") {
      const requestId = this.cookie(request, "studyos_oauth");
      const result = requestId ? this.oauth.resultFor(requestId) : null;
      if (!requestId || !result) return this.json(200, { state: "missing" });
      if (result.state === "ready") {
        return this.json(200, result, { "set-cookie": this.clearOauthCookie() });
      }
      const pending = this.oauth.pendingConsent(requestId);
      const cloud = Boolean(pending && this.oauth.isCloudResource(pending.resource));
      const target = pending && cloud ? this.cloudAccount(pending.resource) : null;
      // Connettore remoto con il sito: si conferma da lì anche senza browser collegati, niente avviso.
      const connected = cloud && this.options.siteUrl ? true : target ? target.ok && this.accountConnected(target.key) : this.connected();
      return this.json(200, { state: "pending", connected });
    }
    if (request.method === "POST" && url.pathname === "/token") {
      return this.exclusive(async () => {
        const form = await this.readForm(request);
        const exchanged = await this.oauth.exchange(form);
        if (!exchanged.ok) {
          if (exchanged.revokedFamily) await this.markDirty();
          return this.json(exchanged.status, { error: exchanged.error });
        }
        await this.markDirty();
        return this.json(200, exchanged.body);
      });
    }
    if (request.method === "POST" && url.pathname === "/revoke") {
      return this.exclusive(async () => {
        const form = await this.readForm(request);
        await this.oauth.revokeToken(form.get("token") ?? "", form.get("client_id") ?? undefined);
        await this.markDirty();
        return this.json(200, {});
      });
    }
    if (request.method === "POST" && url.pathname === "/pair") {
      return this.exclusive(async () => {
        const body = (await this.readJson(request)) as { code?: string };
        const ip = this.clientIp(request);
        const code = this.options.pairMode === "key"
          ? (typeof body?.code === "string" ? body.code : "").trim()
          : (typeof body?.code === "string" ? body.code : "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        // Finestra scorrevole per IP: 8 errori negli ultimi 10 minuti bloccano solo quell'IP;
        // i tentativi rifiutati durante il blocco non contano, così il blocco finisce da solo.
        const recent = this.recentPairFailures(ip);
        if (recent.length >= PAIR_MAX_FAILURES) return this.json(429, { error: "Troppi tentativi. Attendi qualche minuto." });
        if (!this.pairAccepts(code)) {
          this.setBounded(this.pairFailureByIp, ip, [...recent, this.now()].slice(-PAIR_MAX_FAILURES));
          await this.markDirty();
          const error = this.options.pairMode === "key"
            ? "Chiave non valida."
            : "Codice non valido o scaduto. Riavvia npm run agent e usa il codice nuovo.";
          return this.json(401, { error });
        }
        if (this.options.pairMode === "code") this.pairCode = "";
        this.pairFailureByIp.delete(ip);
        const token = randomToken(32);
        const tokenHash = await sha256Base64Url(token);
        this.setBounded(this.bridgeTokens, tokenHash, { tokenHash, browserId: "", account: "", createdAt: this.now() }, MAX_BRIDGE_TOKENS);
        await this.markDirty();
        // Token unico per browser e segreto di approvazione/revoca. L'hub salva solo gli hash.
        return this.json(200, { token, secret: randomToken(32) });
      });
    }
    if (request.method === "POST" && (url.pathname === "/bridge/poll" || url.pathname === "/bridge/heartbeat" || url.pathname === "/bridge/forget" || url.pathname === "/bridge/result" || url.pathname === "/bridge/secret" || url.pathname === "/oauth/decide" || url.pathname === "/oauth/revoke")) {
      const parsedBody = await this.readJson(request);
      const body = (isRecord(parsedBody) ? parsedBody : {}) as { token?: string; id?: string; result?: AgentCallResult; requestId?: string; approve?: boolean; scopes?: string[]; browser?: unknown; cloud?: unknown; scope?: unknown; secret?: unknown };
      const site = siteFromOrigin(origin);
      const asksWork = url.pathname === "/bridge/poll" || url.pathname === "/bridge/heartbeat";
      const isForget = url.pathname === "/bridge/forget";
      const tokenStr = typeof body.token === "string" ? body.token : "";
      const info = parseBrowserInfo(body.browser);
      const access = await this.exclusive(async (): Promise<{ status: number; error: string } | { auth: BridgeAuth; account: string; owner: string }> => {
        const auth = await this.resolveBridgeAuth(tokenStr);
        if (!auth) return { status: 401, error: "Collegamento non riconosciuto." };
        if (auth.kind === "browser") {
          const record = auth.record;
          if ((asksWork || isForget) && info) {
            if (record.browserId && record.browserId !== info.id) {
              return { status: 403, error: "Token non valido per questo browser." };
            }
            if (!record.browserId && isForget && this.isBrowserOwnedByOtherToken(info.id, record.tokenHash)) {
              return { status: 403, error: "Token non valido per questo browser." };
            }
            if (record.browserId && info.name !== undefined) {
              const nextKey = accountKeyOf(info.name);
              if (nextKey && nextKey !== record.account && this.accountUsedByOtherBrowser(nextKey, info.id)) {
                return { status: 403, error: "Nome account già collegato a un altro browser." };
              }
            }
          }
        }
        if (!isForget) {
          this.lastSeen = this.now();
          if (site === "published") this.publishedSeen = this.now();
        }
        if (!asksWork) {
          const owner = auth.kind === "browser" ? (auth.record.browserId || `token:${auth.record.tokenHash}`) : "";
          const account = auth.kind === "browser" ? auth.record.account : "";
          return { auth, account, owner };
        }
        const effectiveBrowser = auth.kind === "browser" && !info && auth.record.browserId
          ? { id: auth.record.browserId, ...(auth.record.account ? { name: this.browsers.get(auth.record.browserId)?.label } : {}) }
          : body.browser;
        const touched = this.touchBrowser(effectiveBrowser, site);
        let save = touched.save;
        if (auth.kind === "browser") {
          if (info && !auth.record.browserId) {
            auth.record.browserId = info.id;
            save = true;
          }
          if (touched.account !== auth.record.account && (info?.name !== undefined || !auth.record.account)) {
            auth.record.account = touched.account;
            save = true;
          }
        }
        if (save) await this.markDirty();
        const owner = auth.kind === "browser" ? (auth.record.browserId || `token:${auth.record.tokenHash}`) : "";
        return { auth, account: auth.kind === "browser" ? auth.record.account : touched.account, owner };
      });
      if ("status" in access) return this.json(access.status, { error: access.error });
      if (url.pathname === "/bridge/heartbeat") return this.json(200, { ok: true });
      // Browser collegato prima dei segreti: ne riceve uno con il token del ponte, senza la chiave.
      // Un segreto nuovo non apre niente: vale solo per i consensi che approverà.
      if (url.pathname === "/bridge/secret") return this.json(200, { secret: randomToken(32) });
      if (isForget) {
        // Il browser si scollega: il suo account sparisce dalle scelte se non ha altri browser.
        await this.exclusive(async () => {
          let changed = false;
          if (access.auth.kind === "browser") {
            const targetId = info?.id || access.auth.record.browserId;
            if (targetId && this.browsers.delete(targetId)) {
              this.savedSeen.delete(targetId);
              changed = true;
            }
            if (this.bridgeTokens.delete(access.auth.record.tokenHash)) changed = true;
          } else if (info && this.browsers.delete(info.id)) {
            this.savedSeen.delete(info.id);
            changed = true;
          }
          if (changed) await this.markDirty();
        });
        return this.json(200, { ok: true });
      }
      if (url.pathname === "/bridge/result") {
        if (!body.id || !body.result) return this.json(400, { error: "Manca l'esito." });
        const resultStatus = await this.exclusive(async () => {
          if (access.auth.kind === "browser") {
            const jobOwner = this.pendingJobOwner.get(body.id ?? "");
            if (jobOwner !== access.owner) return 403;
          }
          this.settle(body.id ?? "", body.result as AgentCallResult);
          await this.markDirty();
          return 200;
        });
        if (resultStatus === 403) return this.json(403, { error: "Azione non assegnata a questo browser." });
        return this.json(200, { ok: true });
      }
      if (url.pathname === "/oauth/decide") {
        const requestId = typeof body.requestId === "string" ? body.requestId : "";
        const pending = this.oauth.pendingConsent(requestId);
        let cloud: CloudGrantRecord | undefined;
        if (pending && this.oauth.isCloudResource(pending.resource) && body.approve === true) {
          if (access.auth.kind === "browser" && access.auth.record.account) {
            const target = this.cloudAccount(pending.resource);
            if (target.ok && target.key !== access.auth.record.account) {
              return this.json(403, { error: "Non puoi approvare un connettore remoto di un altro account." });
            }
          }
          const verified = await this.verifyCloudGrant(body.cloud, pending.resource);
          if (!verified.ok) return this.json(verified.status, { error: verified.error });
          cloud = verified.cloud;
        }
        return this.exclusive(async () => {
          // Il segreto del browser che decide lega a lui la concessione; un'app di prima non lo manda.
          if (body.secret !== undefined && !isBrowserSecret(body.secret)) return this.json(400, { error: "Segreto del browser non valido: ricarica la pagina e riprova." });
          const approver = isBrowserSecret(body.secret) ? await sha256Base64Url(body.secret) : undefined;
          const decided = this.oauth.decide(requestId, body.approve === true, body.scopes ?? [], undefined, cloud, approver);
          if (!decided.ok) return this.json(400, { error: decided.error });
          this.dropStaleConsents();
          await this.markDirty();
          return this.json(200, { ok: true });
        });
      }
      if (url.pathname === "/oauth/revoke") {
        return this.exclusive(async () => {
          // "all" scollega gli assistenti di tutti (solo token legacy di hub locale, mai token di singolo browser).
          if (body.scope === "all") {
            if (access.auth.kind === "browser") {
              return this.json(403, { error: "Il token di un singolo browser non può revocare gli accessi di tutti." });
            }
            this.oauth.revokeAll();
            this.dropStaleConsents();
            await this.markDirty();
            return this.json(200, { ok: true, scope: "all" });
          }
          if (!isBrowserSecret(body.secret)) {
            return this.json(400, { error: "Ricarica la pagina e riprova: questa versione di StudyOS non sa revocare solo gli accessi di questo browser." });
          }
          const cloudOnly = body.scope === "cloud";
          const result = this.oauth.revokeApprover(await sha256Base64Url(body.secret), cloudOnly);
          this.dropStaleConsents();
          await this.markDirty();
          return this.json(200, { ok: true, scope: cloudOnly ? "cloud" : "browser", ...result });
        });
      }
      const job = await this.poll(site, access.account, access.owner);
      return this.json(200, job ?? { type: "idle" });
    }
    if (url.pathname === AGENT_MCP_PATH || url.pathname === "/") return this.mcp(request, url, null);
    const cloudPath = cloudPathOf(url.pathname);
    if (cloudPath && this.options.cloud) return this.mcp(request, url, cloudPath.slug);
    return this.json(404, { error: "Non trovato." });
  }

  /** Form OAuth: x-www-form-urlencoded o JSON; client_id anche da Authorization: Basic (client_secret_basic). */
  private async readForm(request: Request) {
    const raw = await this.readBody(request);
    const json = request.headers.get("content-type")?.includes("application/json") ?? false;
    const form = new URLSearchParams(json ? "" : raw);
    if (json) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw || "{}");
      } catch {
        throw new Error("bad_json");
      }
      if (isRecord(parsed)) {
        for (const [key, value] of Object.entries(parsed)) if (typeof value === "string") form.set(key, value);
      }
    }
    const basic = /^Basic\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
    if (basic && !form.get("client_id")) {
      try {
        const decoded = atob(basic[1].trim());
        const clientId = decodeURIComponent(decoded.slice(0, decoded.includes(":") ? decoded.indexOf(":") : undefined));
        if (clientId) form.set("client_id", clientId);
      } catch {
        // intestazione malformata: il client_id manca e /token risponde invalid_client
      }
    }
    return form;
  }

  /** `slug` = connettore remoto di un account (/u/<slug>/mcp); null = connettore principale. */
  private async mcp(request: Request, url: URL, slug: string | null): Promise<Response> {
    if (request.method === "DELETE") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    // Nessuno stream GET (rimosso dal protocollo 2026-07-28): 405 come chiede la specifica.
    if (request.method !== "POST") return this.json(405, { error: "Usa POST. Il server risponde in JSON." }, { allow: "POST, DELETE" });
    const token = this.bearer(request);
    const resource = slug ? `${this.options.issuer}${cloudMcpPath(slug)}` : this.options.canonical;
    const cloudActor = slug ? await this.cloudActorFor(token, resource) : null;
    const actor: AgentActor | null = slug ? cloudActor : await this.actorFor(token);
    if (!actor) {
      const path = slug ? cloudMcpPath(slug) : url.pathname === AGENT_MCP_PATH ? AGENT_MCP_PATH : "";
      const metadata = `${this.options.issuer}/.well-known/oauth-protected-resource${path}`;
      return this.json(401, { error: "unauthorized" }, {
        "www-authenticate": `Bearer realm="studyos", resource_metadata="${metadata}"`
      });
    }
    let message: unknown;
    try {
      message = JSON.parse(await this.readBody(request) || "null");
    } catch (error) {
      if (error instanceof Error && error.message === "payload") throw error;
      return this.json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON non valido." } });
    }
    const gated = protocolStatus(request, message);
    if (gated) return this.json(gated.status, gated.body);
    const runner = this.options.cloud;
    const grant = cloudActor?.cloud;
    const response = await handleMcpRpc(message, grant && runner && slug
      ? {
        actor,
        ledger: this.ledger,
        connected: () => true,
        invoke: async () => ({ ok: false, code: "invalid", error: "Strumento non disponibile." }),
        cloud: { account: this.cloudLabel(slug), run: (name, args) => runner.run(grant, name, args) }
      }
      : {
        actor,
        ledger: this.ledger,
        connected: (account) => (account === undefined ? this.connected() : this.accountConnected(account)),
        accounts: () => this.accounts(),
        invoke: (call) => this.invoke(call),
        waitForResult: (id) => this.waitForResult(id)
      });
    if (!response) return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
    const version = protocolVersion(request, message);
    const errorCode = response.error && typeof response.error === "object" ? (response.error as { code?: unknown }).code : undefined;
    // 404 solo sul protocollo moderno: un client precedente legge l'errore JSON-RPC su HTTP 200.
    if (version === "2026-07-28" && errorCode === -32601) return this.json(404, response);
    // ChatGPT segna come incoerente una discovery il cui Content-Type è text/event-stream, anche con HTTP 200.
    return this.json(200, response);
  }

  private traceMcp(request: Request, response: Response) {
    const url = new URL(request.url);
    console.log(JSON.stringify({
      studyos: "mcp",
      path: cloudPathOf(url.pathname) ? "/u/:slug/mcp" : url.pathname,
      http: request.method,
      status: response.status,
      protocol: request.headers.get("mcp-protocol-version") ?? "",
      rpc: request.headers.get("mcp-method") ?? "",
      accept: (request.headers.get("accept") ?? "").slice(0, 90),
      origin: request.headers.get("origin") ?? "",
      type: response.headers.get("content-type") ?? ""
    }));
  }

  private invoke(call: { id: string; name: string; args: Record<string, unknown>; actor: AgentActor; account?: string }) {
    return new Promise<AgentCallResult>((resolve) => {
      let settled = false;
      const done = (result: AgentCallResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        void this.exclusive(async () => {
          if (!this.finishers.has(call.id)) return;
          this.finishers.delete(call.id);
          this.ledger.remember(call.id, {
            ok: true,
            data: {
              status: "pending_approval",
              approvalId: call.id,
              message: "L'azione aspetta la conferma della persona in StudyOS. Non ripeterla: avvisa la persona e chiama studyos_approval_status con questo approvalId."
            }
          });
          await this.markDirty();
          done(this.ledger.recall(call.id) ?? { ok: false, code: "failed", error: "Esito non disponibile." });
        });
      }, this.approvalWaitMs);
      void this.exclusive(async () => {
        if (this.dropStaleCalls()) await this.markDirty();
        this.finishers.set(call.id, (result) => {
          this.ledger.remember(call.id, result);
          done(result);
        });
        this.open.add(call.id);
        this.calls.push({ type: "call", id: call.id, name: call.name, args: call.args, actor: call.actor, summary: toolSummary(call.name, call.args), queuedAt: this.now(), account: call.account ?? "" });
        this.claim();
      });
    });
  }

  private settle(id: string, result: AgentCallResult) {
    const index = this.calls.findIndex((item) => item.id === id);
    if (index >= 0) this.calls.splice(index, 1);
    this.open.delete(id);
    this.pendingJobOwner.delete(id);
    const finish = this.finishers.get(id);
    if (finish) {
      this.finishers.delete(id);
      finish(result);
    } else {
      this.ledger.remember(id, result);
    }
    const waiting = this.watchers.get(id);
    this.watchers.delete(id);
    for (const notify of waiting ?? []) notify(result);
  }

  /** Esito di un'azione: se è ancora in attesa di conferma, aspetta un poco che la persona decida. */
  waitForResult(id: string): Promise<AgentCallResult | undefined> {
    const current = this.ledger.recall(id);
    if (!isPendingResult(current) || !this.open.has(id)) return Promise.resolve(current);
    return new Promise((resolve) => {
      const listeners = this.watchers.get(id) ?? new Set<(result: AgentCallResult) => void>();
      const notify = (result: AgentCallResult) => {
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        listeners.delete(notify);
        resolve(this.ledger.recall(id));
      }, this.approvalPollMs);
      listeners.add(notify);
      this.watchers.set(id, listeners);
    });
  }

  /** Toglie dalla coda le azioni che nessun browser ha ritirato in tempo e lo scrive nell'esito. */
  private dropStaleCalls() {
    const limit = this.now() - STALE_CALL_MS;
    let dropped = 0;
    for (let index = this.calls.length - 1; index >= 0; index -= 1) {
      const job = this.calls[index];
      if (job.queuedAt > limit) continue;
      this.calls.splice(index, 1);
      dropped += 1;
      this.settle(job.id, {
        ok: false,
        code: "not_connected",
        error: "StudyOS non ha ricevuto l'azione entro 2 minuti e non l'ha eseguita. Chiedi alla persona di aprire StudyOS e riprova."
      });
    }
    this.dropStaleConsents();
    return dropped > 0;
  }

  /** Richieste di consenso scadute, sostituite, già decise o revocate: non vanno più consegnate. */
  private dropStaleConsents() {
    for (let index = this.consents.length - 1; index >= 0; index -= 1) {
      const pending = this.oauth.pendingConsent(this.consents[index].requestId);
      if (!pending || pending.decided) this.consents.splice(index, 1);
    }
  }

  private async poll(site: BridgeSite, account: string, owner = ""): Promise<Job | null> {
    let resolveJob: (job: Job | null) => void = () => undefined;
    const done = new Promise<Job | null>((resolve) => {
      resolveJob = resolve;
    });
    const entry: Waiter = { site, account, owner, active: true, resolve: (job) => resolveJob(job), timer: null };
    await this.exclusive(async () => {
      this.lastSeen = this.now();
      if (site === "published") this.publishedSeen = this.now();
      if (this.dropStaleCalls()) await this.markDirty();
      this.waiters.push(entry);
      entry.timer = setTimeout(() => {
        void this.exclusive(async () => {
          if (!entry.active) return;
          entry.active = false;
          this.removeWaiter(entry);
          entry.resolve(null);
        });
      }, this.pollWaitMs);
      this.claim();
    });
    return done;
  }

  /**
   * Consegna il lavoro ai browser in attesa. Le richieste di accesso vanno a un browser qualsiasi;
   * un'azione solo a un browser del suo account, così un account scollegato non blocca gli altri.
   */
  private claim() {
    const active = () => this.waiters.filter((waiter) => waiter.active);
    // La richiesta di un connettore remoto va solo ai browser del suo account.
    for (let index = 0; index < this.consents.length;) {
      const job = this.consents[index];
      const chosen = job.account
        ? choosePoller(active().filter((waiter) => waiter.account === job.account), this.publishedFresh(job.account))
        : choosePoller(active(), this.now() - this.publishedSeen < PUBLISHED_FRESH_MS);
      if (!chosen) {
        index += 1;
        continue;
      }
      this.consents.splice(index, 1);
      this.hand(chosen, job);
    }
    for (let index = 0; index < this.calls.length;) {
      const job = this.calls[index];
      const chosen = choosePoller(active().filter((waiter) => waiter.account === job.account), this.publishedFresh(job.account));
      if (!chosen) {
        index += 1;
        continue;
      }
      this.calls.splice(index, 1);
      this.hand(chosen, job);
    }
  }

  private hand(chosen: Waiter, job: Job) {
    chosen.active = false;
    if (chosen.timer) clearTimeout(chosen.timer);
    this.removeWaiter(chosen);
    if (job.type === "call" && chosen.owner) this.pendingJobOwner.set(job.id, chosen.owner);
    chosen.resolve(job);
  }

  private removeWaiter(entry: Waiter) {
    const index = this.waiters.indexOf(entry);
    if (index >= 0) this.waiters.splice(index, 1);
  }

  private pairAccepts(code: string) {
    if (this.options.pairMode === "key") {
      const key = this.options.pairKey ?? "";
      return key.length >= 20 && code.length >= 20 && timingSafeEqual(code, key);
    }
    return Boolean(this.pairCode) && this.now() <= this.pairExpires && timingSafeEqual(code, this.pairCode);
  }

  private async resolveBridgeAuth(token: string): Promise<BridgeAuth | null> {
    if (!token) return null;
    if (timingSafeEqual(token, this.bridgeToken)) return { kind: "legacy" };
    const record = this.bridgeTokens.get(await sha256Base64Url(token));
    return record ? { kind: "browser", record } : null;
  }

  private accountUsedByOtherBrowser(key: string, selfId: string) {
    for (const browser of this.browsers.values()) {
      if (browser.id !== selfId && browser.key === key) return true;
    }
    return false;
  }

  private isBrowserOwnedByOtherToken(browserId: string, selfTokenHash: string) {
    for (const record of this.bridgeTokens.values()) {
      if (record.tokenHash !== selfTokenHash && record.browserId === browserId) return true;
    }
    return false;
  }

  private async verifyCloudGrant(rawCloud: unknown, resource: string): Promise<{ ok: true; cloud: CloudGrantRecord } | { ok: false; status: number; error: string }> {
    const raw = isRecord(rawCloud) ? rawCloud : {};
    if (typeof raw.secret !== "string" || !/^[0-9a-f]{64}$/.test(raw.secret) || !isTimeZone(raw.timeZone)) {
      return { ok: false, status: 400, error: "Permesso cloud mancante o non valido: fai l'accesso al tuo account in StudyOS e riprova." };
    }
    const cloud: CloudGrantRecord = { secret: raw.secret, timeZone: raw.timeZone };
    const checked = this.options.cloud?.verify ? await this.options.cloud.verify(cloud) : "ok";
    if (checked === "revoked") return { ok: false, status: 403, error: "Il permesso cloud non è valido o è stato revocato. Riprova." };
    if (checked === "offline") return { ok: false, status: 503, error: "Il cloud di StudyOS non risponde. Riprova tra poco." };
    if (typeof checked === "object" && checked.status === "ok" && checked.accountSlug) {
      const expectedSlug = cloudSlugOf(resource);
      const matched = expectedSlug === checked.accountSlug
        || (checked.accountName
          ? chooseAccount([{ key: accountKeyOf(checked.accountName), name: checked.accountName, connected: true }], expectedSlug.replace(/-/g, " ")).ok
          : false);
      if (!matched) {
        return { ok: false, status: 403, error: "Questo permesso cloud appartiene a un altro account rispetto all'indirizzo del connettore." };
      }
    }
    return { ok: true, cloud };
  }

  private clearOauthCookie() {
    const secure = this.options.secureCookies ? "; Secure" : "";
    return `studyos_oauth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`;
  }

  private isLoopbackHub() {
    try {
      const host = new URL(this.options.issuer).hostname;
      return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
    } catch {
      return false;
    }
  }

  /** Account dell'indirizzo di un connettore remoto, con la stessa regola dei nomi in chat. */
  private cloudAccount(resource: string): AccountChoice {
    let query = "";
    try {
      query = cloudPathOf(new URL(resource).pathname)?.query ?? "";
    } catch {
      query = "";
    }
    if (!query) return { ok: false, code: "invalid", error: "Indirizzo del connettore non valido." };
    return chooseAccount(this.accounts().filter((account) => account.key), query);
  }

  /**
   * Account di un connettore remoto: quello collegato con lo stesso nome, se l'hub lo conosce,
   * altrimenti il nome scritto nell'indirizzo. I dati li decide il permesso cloud, non il nome.
   */
  private cloudAccountOrSlug(resource: string): AccountChoice {
    const known = this.cloudAccount(resource);
    if (known.ok || known.code !== "not_found") return known;
    const slug = cloudSlugOf(resource);
    // «giulia-bianchi» → «Giulia Bianchi»: solo per mostrarlo, l'account lo decide il permesso cloud.
    const name = slug.split("-").map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
    return slug ? { ok: true, key: accountKeyOf(slug.replace(/-/g, " ")), name } : known;
  }

  private continueUrl() {
    return `${this.options.issuer}/authorize/continue`;
  }

  private cloudLabel(slug: string) {
    const target = this.cloudAccount(`${this.options.issuer}${cloudMcpPath(slug)}`);
    return target.ok ? accountLabel(target.name) : slug.replace(/-/g, " ");
  }

  private async cloudActorFor(token: string, resource: string): Promise<(AgentActor & { cloud: CloudGrantRecord }) | null> {
    if (!token) return null;
    const remote = await this.oauth.authenticate(token, undefined, resource);
    if (!remote?.cloud) return null;
    return { name: remote.name, source: "oauth", scopes: remote.scopes, cloud: remote.cloud };
  }

  private async actorFor(token: string): Promise<AgentActor | null> {
    if (token && timingSafeEqual(token, this.serviceToken)) {
      return { name: "Client locale", source: "stdio", scopes: ["studyos:read", "studyos:write"] };
    }
    const remote = await this.oauth.authenticate(token);
    if (!remote) return null;
    return { name: remote.name, source: "oauth", scopes: remote.scopes };
  }

  private bearer(request: Request) {
    const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
    return match?.[1]?.trim() ?? "";
  }

  private metadata() {
    const issuer = this.options.issuer;
    return {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`,
      revocation_endpoint: `${issuer}/revoke`,
      revocation_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["studyos:read", "studyos:write", "offline_access"],
      service_documentation: "https://massimilianociconte.github.io/StudyOS/"
    };
  }

  private messagePage(text: string) {
    return `<!doctype html><meta charset="utf-8"><title>StudyOS</title><meta name="viewport" content="width=device-width, initial-scale=1"><p style="font: 16px/1.45 system-ui, sans-serif; max-width: 440px; margin: 40px auto; padding: 0 16px">${escapeHtml(text)}</p>`;
  }

  /**
   * `accountName` = connettore remoto. Con `cloud` (e `siteUrl`) la pagina offre la conferma sul sito di
   * StudyOS, con il codice da confrontare; la richiesta arriva anche ai browser collegati dell'account.
   */
  private authorizePage(clientName: string, accountName?: string, cloud?: { requestId: string; code: string }) {
    const site = cloud && this.options.siteUrl ? `${this.options.siteUrl}#collega=${encodeURIComponent(cloud.requestId)}` : "";
    const ask = accountName
      ? site
        ? `<b>${escapeHtml(clientName)}</b> chiede di usare lo StudyOS di <b>${escapeHtml(accountName)}</b> anche quando l'app è chiusa. Conferma in StudyOS, con l'accesso al tuo account: dopo, le modifiche partono senza altre conferme e si revocano in Impostazioni → Agenti.`
        : `<b>${escapeHtml(clientName)}</b> chiede di usare lo StudyOS di <b>${escapeHtml(accountName)}</b> anche quando l'app è chiusa. ${escapeHtml(accountName)} deve aprire StudyOS, con l'accesso al suo account, e confermare in Impostazioni → Agenti. Dopo, le modifiche partono senza altre conferme.`
      : `<b>${escapeHtml(clientName)}</b> chiede di usare il tuo studio. Apri StudyOS e conferma la richiesta in Impostazioni → Agenti. Le modifiche resteranno comunque da approvare una per una.`;
    const confirm = site
      ? `<p><a class="button" href="${escapeHtml(site)}">Conferma in StudyOS</a></p>
  <p>Codice: <b class="code">${escapeHtml(cloud?.code ?? "")}</b>. In StudyOS deve comparire lo stesso: se è diverso, non confermare.</p>
  <p class="small">Se StudyOS è già aperto e collegato su un tuo dispositivo, la richiesta compare anche lì.</p>`
      : "";
    return `<!doctype html>
<meta charset="utf-8">
<title>Collega StudyOS</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #10131d; color: #f4f1ea; font: 16px/1.45 ui-sans-serif, system-ui, sans-serif; }
  main { width: min(440px, calc(100% - 32px)); padding: 28px; border-radius: 28px; background: #1b2030; }
  h1 { margin: 0 0 8px; font-size: 28px; }
  p { color: #c8c2b8; }
  b { color: #f4f1ea; }
  .code { font-size: 20px; letter-spacing: 0.08em; }
  .small { font-size: 14px; }
  .button { display: inline-flex; min-height: 44px; align-items: center; padding: 0 20px; border-radius: 999px; background: #7cf7c8; color: #10131d; font-weight: 800; text-decoration: none; }
</style>
<main>
  <h1>StudyOS</h1>
  <p>${ask}</p>
  ${confirm}
  <p id="status">In attesa della tua conferma…</p>
</main>
<script>
  const status = document.getElementById("status");
  const hint = ${JSON.stringify(this.options.disconnectedHint)};
  const tick = async () => {
    const response = await fetch("/oauth/wait", { headers: { "accept": "application/json" } });
    const body = await response.json();
    if (body.state === "ready" && typeof body.redirectTo === "string") {
      location.replace(body.redirectTo);
      return;
    }
    if (body.state === "missing") {
      status.textContent = "La richiesta è scaduta. Torna all'agente e ripeti il collegamento.";
      return;
    }
    if (body.connected === false) status.textContent = hint;
    setTimeout(tick, 1000);
  };
  tick();
</script>`;
  }

  private cookie(request: Request, name: string) {
    const header = request.headers.get("cookie") ?? "";
    const match = header.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
    if (!match) return "";
    try {
      return decodeURIComponent(match.slice(name.length + 1));
    } catch {
      return "";
    }
  }

  private async readBody(request: Request) {
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > BODY_LIMIT) throw new Error("payload");
    if (!request.body) return "";
    const reader = request.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    let total = 0;
    let out = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > BODY_LIMIT) {
          await reader.cancel().catch(() => undefined);
          throw new Error("payload");
        }
        out += decoder.decode(value, { stream: true });
      }
      out += decoder.decode();
      return out;
    } finally {
      reader.releaseLock();
    }
  }

  private async readJson(request: Request): Promise<unknown> {
    const raw = await this.readBody(request);
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error("bad_json");
    }
  }

  private async markDirty() {
    this.dirty = true;
    if (this.options.persist) await this.options.persist();
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.gate.then(() => fn());
    this.gate = run.then(() => undefined, () => undefined);
    return run;
  }

  private json(status: number, body: unknown, extra: Record<string, string> = {}) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }
    });
  }

  private html(status: number, body: string, extra: Record<string, string> = {}) {
    return new Response(body, {
      status,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...extra }
    });
  }

  private withCors(request: Request, response: Response, mcp: boolean) {
    const origin = request.headers.get("origin");
    if (!origin || !this.options.allowOrigin(origin, mcp)) return response;
    const headers = new Headers(response.headers);
    headers.set("access-control-allow-origin", origin);
    headers.set("vary", "Origin");
    if (this.isLoopbackHub()) headers.set("access-control-allow-private-network", "true");
    // Un client MCP nel browser deve poter leggere la sfida OAuth e la versione del protocollo.
    headers.set("access-control-expose-headers", "www-authenticate, mcp-protocol-version, mcp-session-id");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  private preflight(request: Request, mcp: boolean) {
    const origin = request.headers.get("origin");
    // Intestazioni standard MCP più le Mcp-Param-* dei tool (elenco consentito, niente eco libero).
    const asked = (request.headers.get("access-control-request-headers") ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter((item) => (BASE_ALLOWED_HEADERS as readonly string[]).includes(item) || /^mcp-param-[a-z0-9_-]{1,64}$/.test(item));
    const allowed = new Set([...BASE_ALLOWED_HEADERS, ...asked]);
    const headers = new Headers({
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
      "access-control-allow-headers": [...allowed].join(", "),
      "access-control-max-age": "600"
    });
    if (this.isLoopbackHub()) headers.set("access-control-allow-private-network", "true");
    if (origin && this.options.allowOrigin(origin, mcp)) {
      headers.set("access-control-allow-origin", origin);
      headers.set("vary", "Origin");
    }
    return new Response(null, { status: 204, headers });
  }
}
