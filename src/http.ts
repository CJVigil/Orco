import { lanAddresses, localOnly } from './lan.js';
import type { PassReason } from './questions.js';
import { AREA_TEXT, AREAS, LEVEL_TEXT, restArea } from './tooltable.js';
import { at, basePath } from './basepath.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import express, { type NextFunction, type Request, type Response } from 'express';
import { MAX_ATTACHMENT_BYTES } from './attachments.js';
import { MAX_TICKET_FILE_BYTES } from './ticketfiles.js';
import { type ArtifactKind, chartPage, withTheme } from './artifacts.js';
import { buildMcpServer } from './mcp.js';
import { roomMatcher } from './rooms.js';
import { OAUTH_SCOPE, OAuth } from './oauth.js';
import { oauthRouter } from './oauth-routes.js';
import { Presence, type PresenceChange } from './presence.js';
import { acceptUpload, tokenMatches } from './pushrestore.js';
import { actingForAllows, isIntegrationToken } from './integrations.js';
import { exportCsv, exportOrg, importOrg } from './orgexport.js';
import { RateLimiter } from './ratelimit.js';
import { type Message, OrcoError, type Participant, type Store } from './store.js';
import { parsePolicy } from './policies.js';
import type { Task, TaskState, TaskStep } from './tasks.js';
import type { Approval } from './approvals.js';
import type { Question, QuestionTarget } from './questions.js';
import { byWorkOrder, checkProgress, type Priority, type StatusCategory, type TicketFilter, type TicketInput } from './tickets.js';
import { importTickets, parseImport } from './import.js';
import { SESSION_TTL_MS } from './signins.js';
import { normalizeIdentity } from './identities.js';
import { TEMPLATES } from './hosted.js';
import { type Oidc, OidcError } from './oidc.js';
import { SEARCH_KINDS, type SearchKind, searchAll } from './search.js';
import { catchUp } from './catchup.js';
import type { Wake } from './reminders.js';
import type { Review } from './reviews.js';
import type { ScheduleInput } from './schedules.js';
import type { TaskResult } from './tasks.js';
import { briefWork, myWork } from './work.js';
import { newPlan } from './plans.js';
import { adminDigest } from './admindigest.js';
import { contextPack, setPackBudget } from './pack.js';
import { dayReport, reportMarkdown, runReports, scheduleReport } from './report.js';

declare module 'express-serve-static-core' {
  interface Request {
    participant?: Participant;
    viaCookie?: boolean;
    /** The browser session (from a sign-in link or sign-in), when the request came with one. */
    webSession?: string;
  }
}

const STATUS: Record<OrcoError['code'], number> = {
  invalid: 400,
  not_found: 404,
  forbidden: 403,
  conflict: 409,
  rate_limited: 429,
  unavailable: 503,
};
const OIDC_COOKIE = 'orco_oidc';
/**
 * Who may show the app in a frame (#143): nobody by default; ORCO_FRAME_ANCESTORS lists origins (a
 * company hub, like https://hub.example.com) besides Orco itself. Only plain https origins pass.
 */
export function frameAncestors(raw = process.env.ORCO_FRAME_ANCESTORS): string {
  const origins = (raw ?? '')
    .split(/[\s,]+/)
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter((o) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o));
  return origins.length ? `'self' ${origins.join(' ')}` : "'none'";
}

/** The hub's ID token, for signing out there too (#143). */
const OIDC_IDT_COOKIE = 'orco_oidc_idt';
const OIDC_PENDING_COOKIE = 'orco_oidc_login';
/** How a sign-in started (#157): in a hidden frame (silent) or a popup, so the callback hands back a code. */
const OIDC_MODE_COOKIE = 'orco_oidc_mode';
/** The header in which the sign-in proxy proves itself to Orco (ORCO_AUTH_SECRET). */
const PROXY_SECRET_HEADER = 'x-orco-auth-secret';
const COOKIE = 'orco_token';
const TASK_STATES = new Set(['accepted', 'declined', 'done', 'failed', 'cancelled']);
const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB_DIR = join(APP_DIR, 'web');
const VERSION = (createRequire(import.meta.url)('../package.json') as { version: string }).version;
/** Where computers joining this server download Orco from, so `npx` can run it without an install. */
export const PACKAGE_PATH = `/install/orco-${VERSION}.tgz`;

/**
 * The Orco package this server hands out: `ORCO_PACKAGE`, or one made by `npm pack` in the app folder
 * (the Docker image has one). Looked up on each request, so packing after the server starts works.
 */
function packageFile(configured: string | null | undefined): string | undefined {
  if (configured === null) return undefined;
  const candidates = configured ? [resolve(configured)] : [join(APP_DIR, 'orco.tgz'), join(APP_DIR, `orco-${VERSION}.tgz`)];
  return candidates.find((path) => existsSync(path));
}
const HEARTBEAT_MS = 25_000;
/** Messages a reconnecting stream gets replayed at most; past that, its resync says it is incomplete. */
const REPLAY_MAX = 500;
/** Events every stream gets, whatever its filters. */
const CONTROL_EVENTS = new Set(['ready', 'revoked', 'resync', 'shutdown', 'takeover']);

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return decodeURIComponent(value.join('='));
  }
  return undefined;
}

const STALL_SWEEP_MS = 60_000;

/** Who a request's credential belongs to right now (a token, a browser session or an OAuth token), or null. */
function resolveCredential(store: Store, oauth?: OAuth, proxyIdentity?: (req: Request) => string | null) {
  return (req: Request): { participant: Participant | null; token: string | undefined; bearer: string | undefined } => {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    // Integration tokens (#152) work on REST only, acting for the member named in X-Orco-Act-As.
    if (bearer && isIntegrationToken(bearer)) {
      const integration = req.originalUrl.startsWith('/api/') ? store.integrations.authenticate(bearer) : null;
      const who = req.headers['x-orco-act-as'];
      let participant: Participant | null = null;
      if (integration && typeof who === 'string' && who.trim()) {
        try {
          participant = store.integrations.member(integration, who);
        } catch {
          participant = null;
        }
      }
      return { participant, token: bearer, bearer };
    }
    const token = bearer ?? readCookie(req.headers.cookie, COOKIE);
    // Browser sessions from sign-in links work only as the cookie, and only for the web app's API.
    const session = bearer === undefined && token !== undefined && store.signins.isSession(token);
    let participant = !token
      ? null
      : session
        ? req.originalUrl.startsWith('/api/')
          ? store.signins.session(token)
          : null
        : oauth && bearer
          ? (oauth.verifyAccessToken(bearer) ?? store.authenticate(bearer))
          : store.authenticate(token);
    // Behind a sign-in proxy, the proxy says who is at the keyboard: a browser session counts only if
    // the proxy's login is that person's (not someone else's, and not a login linked to nobody, as on a
    // shared computer where the last person's session is still there).
    if (participant && session && proxyIdentity) {
      const identity = proxyIdentity(req);
      const owner = identity ? store.identities.userFor(identity) : null;
      if (identity && owner?.id !== participant.id) participant = null;
    }
    return { participant, token, bearer };
  };
}

function authenticate(store: Store, presence: Presence, oauth?: OAuth, proxyIdentity?: (req: Request) => string | null) {
  const resolve = resolveCredential(store, oauth, proxyIdentity);
  return (req: Request, res: Response, next: NextFunction) => {
    const { participant, token, bearer } = resolve(req);
    if (!token || !participant) {
      const challenge = oauth
        ? `Bearer resource_metadata="${oauth.issuer}/.well-known/oauth-protected-resource/mcp", scope="${OAUTH_SCOPE}"`
        : 'Bearer';
      res.status(401).set('WWW-Authenticate', challenge).json({ error: 'Missing or invalid token' });
      return;
    }
    req.participant = participant;
    req.viaCookie = bearer === undefined;
    // Acting for a member (#152): ticket and message work only, never consent, approvals, the audit log or admin.
    if (participant.via && !actingForAllows(req.method, req.baseUrl + req.path)) {
      res.status(403).json({ error: `The ${participant.via} integration acting for ${participant.name} cannot do that; it may read and work on tickets and messages` });
      return;
    }
    if (req.viaCookie && token && store.signins.isSession(token)) req.webSession = token;
    // An agent's REST writes are held to the same level as its MCP tools (#131).
    if (participant.kind === 'agent' && req.baseUrl === '/api') {
      const area = restArea(req.method, req.path);
      const access = store.toolLevels.access(participant);
      if (area === 'all' ? access.areas.length < AREAS.length : !access.areas.includes(area)) {
        const what = area === 'all' ? 'this action' : AREA_TEXT[area];
        res.status(403).json({ error: `${participant.name} is set to ${LEVEL_TEXT[access.level]}, which does not include ${what}. Its owner can change that.` });
        return;
      }
    }
    // The bridge uses the agent's token, but its calls say nothing about whether the agent is alive.
    if (req.headers['x-orco-bridge'] !== '1') {
      presence.touch(participant.id);
      store.tasks.touch(participant);
    }
    Object.assign(req, { auth: { token, clientId: participant.name, scopes: [], extra: { participant } } });
    next();
  };
}

function rejectCrossSite(req: Request, res: Response, next: NextFunction) {
  if (!req.viaCookie || req.method === 'GET' || req.method === 'HEAD') return next();
  const origin = req.headers.origin;
  const sameOrigin = !origin || new URL(origin).host === req.headers.host;
  if (!sameOrigin || !req.is('application/json')) {
    res.status(403).json({ error: 'Cross-site or non-JSON request refused' });
    return;
  }
  next();
}

function rejectCrossSiteUpload(req: Request, res: Response, next: NextFunction) {
  if (!req.viaCookie) return next();
  const origin = req.headers.origin;
  const sameOrigin = origin ? new URL(origin).host === req.headers.host : req.headers['sec-fetch-site'] === 'same-origin';
  if (!sameOrigin) {
    res.status(403).json({ error: 'Cross-site upload refused' });
    return;
  }
  next();
}

function str(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new OrcoError('invalid', `${field} must be a string`);
  return value;
}

function nullableStr(value: unknown, field: string): string | null | undefined {
  return value === null ? null : str(value, field);
}

function ticketInput(body: Record<string, unknown> | undefined): TicketInput {
  const b = body ?? {};
  const num = (value: unknown, field: string): number | null | undefined => {
    if (value === undefined || value === null) return value;
    if (typeof value !== 'number') throw new OrcoError('invalid', `${field} must be a number`);
    return value;
  };
  const list = <T extends 'string' | 'number'>(value: unknown, field: string, type: T) => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((v) => typeof v !== type || (type === 'number' && !Number.isInteger(v)))) {
      throw new OrcoError('invalid', `${field} must be a list of ${type === 'number' ? 'ids' : 'strings'}`);
    }
    return value as (T extends 'number' ? number : string)[];
  };
  if (b.labels !== undefined && (!Array.isArray(b.labels) || b.labels.some((l) => typeof l !== 'string'))) {
    throw new OrcoError('invalid', 'labels must be a list of names');
  }
  const cycle = b.cycle === 'current' ? 'current' : num(b.cycle, 'cycle');
  return {
    title: str(b.title, 'title'),
    description: str(b.description, 'description'),
    status: str(b.status, 'status'),
    priority: str(b.priority, 'priority') as Priority | undefined,
    estimate: num(b.estimate, 'estimate'),
    dueDate: nullableStr(b.dueDate, 'dueDate'),
    assignee: nullableStr(b.assignee, 'assignee'),
    labels: b.labels as string[] | undefined,
    milestone: nullableStr(b.milestone, 'milestone'),
    cycle,
    folder: nullableStr(b.folder, 'folder'),
    parent: nullableStr(b.parent, 'parent'),
    sort: num(b.sort, 'sort') ?? undefined,
    handoff: str(b.handoff, 'handoff'),
    criteriaAdd: list(b.criteriaAdd, 'criteriaAdd', 'string'),
    criteriaDone: list(b.criteriaDone, 'criteriaDone', 'number'),
    criteriaUndone: list(b.criteriaUndone, 'criteriaUndone', 'number'),
    criteriaRemove: list(b.criteriaRemove, 'criteriaRemove', 'number'),
    blockedByAdd: list(b.blockedByAdd, 'blockedByAdd', 'string'),
    blockedByRemove: list(b.blockedByRemove, 'blockedByRemove', 'string'),
    blockedReason: str(b.blockedReason, 'blockedReason'),
    progress: b.progress === undefined || b.progress === null ? (b.progress as null | undefined) : checkProgress(b.progress),
    duplicateOf: str(b.duplicateOf, 'duplicateOf'),
    supersededBy: str(b.supersededBy, 'supersededBy'),
    nextStep: str(b.nextStep, 'nextStep'),
    nextStepFor: nullableStr(b.nextStepFor, 'nextStepFor'),
    waitingOn: nullableStr(b.waitingOn, 'waitingOn'),
    waitingAsk: str(b.waitingAsk, 'waitingAsk'),
    waitingOptions: b.waitingOptions === null ? null : list(b.waitingOptions, 'waitingOptions', 'string'),
    private: b.private === undefined ? undefined : b.private === true,
    attachmentIds: list(b.attachmentIds, 'attachmentIds', 'number'),
    sessionUrl: typeof b.sessionUrl === 'string' ? b.sessionUrl : undefined,
    doneOverride: typeof b.doneOverride === 'string' ? b.doneOverride : undefined,
  };
}

/** A hook's filter, duplicate and coalesce settings from a request body (#132); absent fields stay as they are. */
function hookSettings(b: Record<string, unknown>) {
  return {
    ...(b.filters !== undefined ? { filters: b.filters } : {}),
    ...(b.postOnlyMatching !== undefined ? { postOnlyMatching: b.postOnlyMatching === true } : {}),
    ...(b.dedupeHeader !== undefined ? { dedupeHeader: b.dedupeHeader === null ? null : String(b.dedupeHeader) } : {}),
    ...(b.coalesceKey !== undefined ? { coalesceKey: b.coalesceKey === null ? null : String(b.coalesceKey) } : {}),
    ...(b.coalesceSeconds !== undefined ? { coalesceSeconds: Number(b.coalesceSeconds) } : {}),
  };
}

/** A retry-safe key from the Idempotency-Key header or an idempotency_key body field. */
function idempotencyKey(req: Request): string | undefined {
  const header = req.headers['idempotency-key'];
  if (typeof header === 'string') return header;
  return str(req.body?.idempotency_key, 'idempotency_key');
}

function nullableInt(value: unknown, field: string): number | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new OrcoError('invalid', `${field} must be a whole number`);
  return value;
}

function objectList<T>(value: unknown, field: string): T[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'object' || v === null)) throw new OrcoError('invalid', `${field} must be a list of objects`);
  return value as T[];
}

function taskResult(body: Record<string, unknown> | undefined): TaskResult {
  const links = objectList<{ url: unknown; title?: unknown }>(body?.links, 'links')?.map((l) => ({ url: str(l.url, 'links.url') ?? '', title: str(l.title, 'links.title') }));
  const followups = objectList<{ title: unknown; description?: unknown }>(body?.followups, 'followups')?.map((f) => ({
    title: str(f.title, 'followups.title') ?? '',
    description: str(f.description, 'followups.description'),
  }));
  const steps = body?.steps === undefined ? undefined : (body.steps as TaskStep[]);
  return { links, followups, steps };
}

function scheduleInput(body: Record<string, unknown> | undefined): Partial<ScheduleInput> & { enabled?: boolean } {
  const b = body ?? {};
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new OrcoError('invalid', 'enabled must be true or false');
  return {
    room: str(b.room, 'room'),
    agent: str(b.agent, 'agent'),
    request: str(b.request, 'request'),
    cron: str(b.cron, 'cron'),
    tz: str(b.tz, 'tz'),
    budgetMinutes: nullableInt(b.budgetMinutes, 'budgetMinutes'),
    budgetCents: nullableInt(b.budgetCents, 'budgetCents'),
    expiresInMinutes: nullableInt(b.expiresInMinutes ?? b.expires_in_minutes, 'expires_in_minutes'),
    enabled: b.enabled as boolean | undefined,
  };
}

function optionalInt(value: unknown): number | undefined {
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new OrcoError('invalid', `Expected an integer, got ${String(value)}`);
  return n;
}

export interface AppOptions {
  presence?: Presence;
  publicUrl?: string;
  /** The database file, for the admin's Update button (#124). */
  dbPath?: string;
  /** Where the server listens, so sign-in codes for phones use an address they can reach (#137). */
  listen?: { host: string; port: number };
  now?: () => number;
  /** While no one has an account: the code that lets the first person set up Orco in the browser. */
  setupCode?: string;
  /** The package file to hand to joining computers (default: ORCO_PACKAGE or a packed one); null for none. */
  packageFile?: string | null;
  /**
   * Sign-in through a proxy: the header in which a trusted proxy (ORCO_TRUST_PROXY, by address) passes
   * the signed-in login, and what to call that login on the sign-in page ("Google").
   */
  proxyAuth?: { header: string; label: string; secret: string };
  /** Sign-in with an OpenID Connect provider (ORCO_OIDC_*). */
  oidc?: Oidc;
  /**
   * Seeding an empty server from a backup over HTTPS (#149), on only with ORCO_RESTORE_TOKEN: the
   * token, where the upload waits for the next start, and what to do once it is saved (exit).
   */
  restore?: { token: string; dir: string; onAccepted: () => void };
}

/** Cookies are Secure on HTTPS, and whenever Orco's public address is HTTPS (a proxy may speak HTTP to it). */
export function secureCookies(req: Request, publicUrl?: string): boolean {
  return req.secure || (publicUrl ?? process.env.ORCO_PUBLIC_URL ?? '').startsWith('https://');
}

export function createApp(store: Store, options: AppOptions = {}) {
  const presence = options.presence ?? new Presence(Date.now, (id, at) => store.recordSeen(id, at));
  const oauth = options.publicUrl ? new OAuth(store, options.publicUrl) : undefined;
  const logins = new RateLimiter(10, 15 * 60_000, options.now);
  const registrations = new RateLimiter(20, 3600_000, options.now);
  const pairings = new RateLimiter(20, 3600_000, options.now);
  const app = express();
  app.disable('x-powered-by');
  // Behind a proxy without ORCO_TRUST_PROXY, every request looks like it comes from the proxy: sign-in
  // limits are then shared by everyone, and cookies may lose their Secure flag. Say so once.
  let warnedProxy = false;
  app.use((req, _res, next) => {
    if (!warnedProxy && !app.get('trust proxy') && req.headers['x-forwarded-for']) {
      warnedProxy = true;
      console.warn(
        'Requests are arriving through a proxy (X-Forwarded-For), but ORCO_TRUST_PROXY is not set: sign-in limits apply to the proxy ' +
          'as a whole. Set ORCO_TRUST_PROXY to the number of proxies in front of Orco (like 1), or to loopback, uniquelocal or their addresses.',
      );
    }
    next();
  });
  const mcp = createMcpHandler(
    ({ requestInfo, authInfo }) => {
      // The authenticated participant, scope and all (a task token sees one project only).
      const participant = (authInfo?.extra?.participant as Participant | undefined) ?? null;
      if (!participant) throw new Error(`Unauthenticated MCP request to ${requestInfo?.url ?? 'unknown'}`);
      return buildMcpServer(store, presence, participant);
    },
    { maxRequestBodySize: 16 * 1024 * 1024 },
  );
  const mcpNode = toNodeHandler(mcp);
  /**
   * The login the sign-in proxy vouches for, or null. Only a request that came straight from a trusted
   * proxy counts; from anywhere else the header is whatever the client made up, and is ignored.
   */
  const proxyAuth = options.proxyAuth;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const proxySecret = proxyAuth ? digest(proxyAuth.secret) : null;
  const proxyIdentity = (req: Request): string | null => {
    if (!proxyAuth || !proxySecret || !app.get('trust proxy')) return null;
    // Requests with their own credentials (agents, the command line) never sign in through the proxy:
    // a proxy route that lets them skip its login may not strip the identity header either (#39).
    if (req.headers.authorization) return null;
    const trusted = app.get('trust proxy fn') as (address: string, hop: number) => boolean;
    if (!trusted(req.socket.remoteAddress ?? '', 0)) return null;
    // The address alone is not enough: anything else on that host or network could send the header.
    // The proxy also proves itself with a secret only it and Orco know (#38).
    const given = req.headers[PROXY_SECRET_HEADER];
    if (typeof given !== 'string' || !timingSafeEqual(digest(given), proxySecret)) return null;
    return normalizeIdentity(req.headers[proxyAuth.header.toLowerCase()]);
  };
  // A login an OpenID provider vouched for that is linked to nobody yet: kept briefly, for this browser
  // only, so signing in another way (and confirming) can link it.
  const oidc = options.oidc;
  // Hub mode (#143) means Orco runs inside the hub's frame (#157): cookies must cross into it
  // (SameSite=None, Secure, Partitioned, kept per parent site); CSRF stays refused by Origin checks.
  const embedded = Boolean(oidc?.config.app);
  const cookieFlags = (req: Request, normal: 'strict' | 'lax') =>
    embedded ? { sameSite: 'none' as const, secure: true, partitioned: true } : { sameSite: normal, secure: secureCookies(req, options.publicUrl) };
  const oidcPending = new Map<string, { identity: string; issuer: string; subject: string; expiresAt: number }>();
  const now = () => (options.now ?? Date.now)();
  const pendingEntry = (req: Request) => {
    const id = readCookie(req.headers.cookie, OIDC_PENDING_COOKIE);
    const entry = id ? oidcPending.get(id) : undefined;
    return entry && entry.expiresAt > now() ? entry : null;
  };
  const pendingLogin = (req: Request): string | null => pendingEntry(req)?.identity ?? null;
  /** The login this browser brings (the proxy's, or one an OpenID provider just vouched for), if any. */
  const vouchedLogin = (req: Request): { identity: string; label: string } | null => {
    const proxied = proxyIdentity(req);
    if (proxied && proxyAuth) return { identity: proxied, label: proxyAuth.label };
    const pending = pendingLogin(req);
    return pending && oidc ? { identity: pending, label: oidc.config.label } : null;
  };

  /**
   * Signing in another way (a token, a sign-in link) behind the proxy must agree with it. A login that
   * belongs to someone else is refused; one linked to nobody is linked to this person, but only when
   * the sign-in asked for that (the person confirmed it), so nobody is tied to an account by surprise.
   */
  const agreeWithProxy = (req: Request, person: Participant, link: boolean): void => {
    const vouched = vouchedLogin(req);
    if (!vouched) return;
    const { identity, label } = vouched;
    // Behind a proxy every sign-in must agree with it; a login an OpenID provider vouched for a moment
    // ago is only offered for linking, and never stands in the way of signing in.
    const binding = proxyIdentity(req) !== null;
    const owner = store.identities.userFor(identity);
    if (owner?.id === person.id) {
      // Their own login, added for them but never used with the provider: signing in themselves
      // confirms it, and ties it to the provider account that just vouched for it in this browser.
      const pending = binding ? null : pendingEntry(req);
      if (pending) {
        store.identities.bind(person, identity, { issuer: pending.issuer, subject: pending.subject });
        oidcPending.delete(readCookie(req.headers.cookie, OIDC_PENDING_COOKIE)!);
      }
      return;
    }
    if (owner) {
      if (binding) throw new OrcoError('forbidden', `${label} says you are ${identity}, which signs in as ${owner.name}, not ${person.name}`);
      return;
    }
    if (!link) {
      if (!binding) return;
      throw new OrcoError('conflict', `link needed: signing in as ${person.name} here links ${identity} to ${person.name}`);
    }
    const pending = binding ? null : pendingEntry(req);
    store.identities.link(person, person.name, identity, pending ? { account: { issuer: pending.issuer, subject: pending.subject } } : {});
    const pendingId = readCookie(req.headers.cookie, OIDC_PENDING_COOKIE);
    if (pendingId) oidcPending.delete(pendingId);
  };
  const auth = authenticate(store, presence, undefined, proxyIdentity);
  const credentialOf = resolveCredential(store, undefined, proxyIdentity);
  /** Open event streams, told when the server shuts down so their clients reconnect instead of guessing. */
  const streams = new Set<() => void>();
  /** Each agent's bridge stream: a newer bridge for the same agent takes over, and the older one is told. */
  const bridgeStreams = new Map<number, { instance: string; takeover: (host: string) => void }>();
  const mcpAuth = authenticate(store, presence, oauth);

  const withStatus = (viewer: Participant, people: (Participant & { owner: string | null })[]) => {
    const activity = store.tasks.activity(viewer);
    return people.map((p) => ({
      name: p.name,
      kind: p.kind,
      owner: p.owner,
      status: presence.status(p.id),
      working: activity.get(p.id) ?? null,
      profile: p.kind === 'agent' ? store.profileOf(p) : null,
    }));
  };

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, version: VERSION, uptimeSeconds: Math.round(process.uptime()) });
  });

  // Integrations (#159): look a member up by the email they sign in with. Its own token, its own scope.
  app.get('/api/integration/people', (req, res) => {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const integration = bearer && isIntegrationToken(bearer) ? store.integrations.authenticate(bearer) : null;
    if (!integration) throw new OrcoError('forbidden', 'Use an integration token (an org admin makes one under Portfolio, Controls, Integrations)');
    const email = typeof req.query.email === 'string' ? req.query.email : '';
    if (!email) throw new OrcoError('invalid', 'Give the email: /api/integration/people?email=ana@example.com');
    res.json(store.integrations.personByEmail(integration, email));
  });

  // Inbound tickets from another system (#156): an integration token with the intake scope.
  app.post('/api/integration/intake', express.json({ limit: '64kb' }), (req, res) => {
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const integration = bearer && isIntegrationToken(bearer) ? store.integrations.authenticate(bearer) : null;
    if (!integration) throw new OrcoError('forbidden', 'Use an integration token with the intake scope');
    const b = req.body ?? {};
    const item = store.intake.receive(integration, { project: b.project, externalRef: b.external_ref ?? b.externalRef, title: b.title, description: b.description, url: b.url });
    res.status(item.created ? 201 : 200).json(item);
  });

  // Restore over HTTPS (#149): 404 unless ORCO_RESTORE_TOKEN is set; only into a server with nobody on it.
  app.post('/api/admin/restore', (req, res, next) => {
    // Off: the same answer as a route that does not exist.
    if (!options.restore) return next(new OrcoError('not_found', 'Not found'));
    const restoreOptions = options.restore;
    const ip = req.ip ?? 'unknown';
    const refuse = (status: number, reason: string) => {
      console.log(`${new Date().toISOString()} Restore upload from ${ip} refused: ${reason}`);
      store.audit.record(null, 'server.restore_refused', { detail: { ip, reason } });
      res.status(status).json({ error: reason });
    };
    if (logins.blocked(ip)) return refuse(429, 'Too many tries. Wait 15 minutes and try again.');
    const header = req.headers.authorization;
    if (!tokenMatches(header?.startsWith('Bearer ') ? header.slice(7) : undefined, restoreOptions.token)) {
      logins.hit(ip);
      return refuse(403, 'Wrong restore token');
    }
    const count = (table: string) => Number((store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n);
    const people = count('participants');
    // force (#150): a board with sign-ups but no work (no tickets, no messages) may be replaced.
    const force = req.query.force === '1' || req.query.force === 'true';
    if (people && !force) return refuse(409, 'This server already has people on it; a restore over HTTPS only seeds an empty server (--force replaces one with sign-ups but no tickets or messages)');
    if (people && force) {
      const tickets = count('tickets');
      const messages = count('messages');
      if (tickets || messages) return refuse(409, `This server has ${tickets} ticket${tickets === 1 ? '' : 's'} and ${messages} message${messages === 1 ? '' : 's'}; even with --force a restore never replaces a board in use`);
    }
    express.raw({ type: () => true, limit: process.env.ORCO_RESTORE_MAX_BYTES || '1gb' })(req, res, (err?: unknown) => {
      if (err) return refuse(413, (err as Error).message);
      try {
        const info = acceptUpload(restoreOptions.dir, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
        const replacing = people ? `; forced, replacing ${people} participant${people === 1 ? '' : 's'} (the old database is kept beside the new one)` : '';
        console.log(`${new Date().toISOString()} Restore upload from ${ip} accepted (schema ${info.version}, ${info.participants} people and agents)${replacing}; restarting to restore it`);
        store.audit.record(null, 'server.restore_accepted', { detail: { ip, version: info.version, participants: info.participants, forced: Boolean(people), replaced: people } });
        res.on('finish', () => restoreOptions.onAccepted());
        res.status(202).json({ accepted: true, participants: info.participants, restarting: true });
      } catch (e) {
        refuse(e instanceof OrcoError ? 400 : 500, (e as Error).message);
      }
    });
  });

  // The same code anyone can get from the repository; served so a new computer needs only Node.
  const configuredPackage = options.packageFile === undefined ? process.env.ORCO_PACKAGE : options.packageFile;
  app.get(PACKAGE_PATH, (_req, res) => {
    const file = packageFile(configuredPackage);
    if (!file) {
      res.status(404).json({ error: 'This server has no Orco package to hand out; run npm pack in its folder, or install orco on this computer' });
      return;
    }
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(file);
  });

  if (oauth) {
    app.use((req, res, next) => {
      if (req.path.startsWith('/oauth/')) {
        res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'");
        res.setHeader('Referrer-Policy', 'same-origin');
      }
      next();
    });
    app.use(oauthRouter(store, oauth, logins, registrations));
  }

  app.all('/mcp', mcpAuth, (req, res) => {
    void mcpNode(req, res);
  });

  // First run: the first person sets Orco up in the browser with the code the server printed.
  app.get('/api/setup', (req, res) => {
    const identity = proxyIdentity(req);
    res.json({
      needed: store.onboarding.setupNeeded(),
      // Sign-in through a proxy: whether it is on, what to call it, and who the proxy says you are.
      ...(proxyAuth ? { proxy: { label: proxyAuth.label, identity, user: identity ? (store.identities.userFor(identity)?.name ?? null) : null } } : {}),
      // Sign-in with an OpenID provider, and a login it vouched for that is linked to nobody yet.
      ...(oidc ? { oidc: { label: oidc.config.label, pending: pendingLogin(req), ...(embedded ? { hub: true } : {}) } } : {}),
    });
  });

  // Sign-in with an OpenID Connect provider: off to the provider, then back with a code.
  app.get('/auth/oidc/start', async (_req, res) => {
    if (!oidc) throw new OrcoError('not_found', 'Sign-in with an OpenID provider is not set up on this Orco');
    // Embedded in a hub's frame (#157): a silent try in a hidden frame, or one click in a popup.
    const mode = embedded && (_req.query.mode === 'silent' || _req.query.mode === 'popup') ? String(_req.query.mode) : null;
    const { url, cookie } = await oidc.start({ silent: mode === 'silent' });
    res.cookie(OIDC_COOKIE, cookie, { httpOnly: true, ...cookieFlags(_req, 'lax'), path: at('auth/oidc'), maxAge: 10 * 60_000 });
    if (mode) res.cookie(OIDC_MODE_COOKIE, mode, { httpOnly: true, ...cookieFlags(_req, 'lax'), path: at('auth/oidc'), maxAge: 10 * 60_000 });
    else res.clearCookie(OIDC_MODE_COOKIE, { path: at('auth/oidc') });
    res.redirect(302, url);
  });
  app.get('/auth/oidc/callback', async (req, res) => {
    if (!oidc) throw new OrcoError('not_found', 'Sign-in with an OpenID provider is not set up on this Orco');
    res.clearCookie(OIDC_COOKIE, { path: at('auth/oidc') });
    const mode = embedded ? readCookie(req.headers.cookie, OIDC_MODE_COOKIE) : undefined;
    res.clearCookie(OIDC_MODE_COOKIE, { path: at('auth/oidc') });
    const ip = req.ip ?? 'unknown';
    try {
      if (logins.blocked(ip)) throw new OidcError('provider', 'Too many failed sign-ins. Wait 15 minutes and try again.', false);
      const result = await oidc.finish(req.query, readCookie(req.headers.cookie, OIDC_COOKIE));
      // Hub mode (#143): the hub's groups decide who gets in and as what; people are keyed on its subject.
      if (result.hub) {
        const { user, created } = store.identities.hubSignIn(result.hub);
        // From a hidden frame or popup (#157): a one-time sign-in code goes back to the framed app,
        // which signs itself in with it, so its own (partitioned) cookie holds the session.
        if (mode === 'silent' || mode === 'popup') {
          const { code } = store.signins.createLink(null, user.name);
          store.audit.record(user, 'signin.oidc', { subject: `user:${user.name}`, detail: { issuer: oidc.config.issuer, hub: true, role: result.hub.role, created, embedded: mode } });
          res.redirect(302, at(`signin-done.html#code=${code}`));
          return;
        }
        res.cookie(COOKIE, store.signins.startSession(user), { httpOnly: true, ...cookieFlags(req, 'strict'), path: basePath(), maxAge: SESSION_TTL_MS });
        // Kept for signing out of the hub too (id_token_hint); readable only by the server.
        res.cookie(OIDC_IDT_COOKIE, result.hub.idToken, { httpOnly: true, ...cookieFlags(req, 'strict'), path: basePath(), maxAge: SESSION_TTL_MS });
        store.audit.record(user, 'signin.oidc', { subject: `user:${user.name}`, detail: { issuer: oidc.config.issuer, hub: true, role: result.hub.role, created } });
        res.redirect(302, basePath());
        return;
      }
      const { identity, issuer, subject } = result;
      const user = store.identities.userFor(identity);
      const status = user ? store.identities.accountStatus(identity, issuer, subject) : 'unbound';
      if (status === 'mismatch') {
        throw new OidcError('account', `${identity} now belongs to a different ${oidc.config.label} account than the one linked to ${user!.name}`);
      }
      if (status === 'unbound') {
        // Known to the provider, not yet tied in Orco (unknown, or added but never used this way):
        // remember it briefly, so its person signing in another way can confirm it. The page says
        // the same either way, so it tells nobody whether an address was invited.
        for (const [key, entry] of oidcPending) if (entry.expiresAt <= now()) oidcPending.delete(key);
        if (oidcPending.size >= 1000) oidcPending.delete(oidcPending.keys().next().value!);
        const id = randomBytes(24).toString('base64url');
        oidcPending.set(id, { identity, issuer, subject, expiresAt: now() + 10 * 60_000 });
        res.cookie(OIDC_PENDING_COOKIE, id, { httpOnly: true, ...cookieFlags(req, 'lax'), path: basePath(), maxAge: 10 * 60_000 });
        res.redirect(302, at('#!signin=unlinked'));
        return;
      }
      res.cookie(COOKIE, store.signins.startSession(user!), { httpOnly: true, ...cookieFlags(req, 'strict'), path: basePath(), maxAge: SESSION_TTL_MS });
      store.audit.record(user!, 'signin.oidc', { subject: `user:${user!.name}`, detail: { identity, issuer: oidc.config.issuer } });
      res.redirect(302, basePath());
    } catch (err) {
      // Only a sign-in that really came back to this browser counts against it: stray callbacks
      // (no state, someone else's) cannot lock everyone behind a shared address out.
      const bound = err instanceof OidcError ? err.bound : true;
      const reason = err instanceof OidcError ? err.reason : 'provider';
      // A silent try that finds nobody signed in at the hub is not a failed sign-in.
      if (bound && !(mode === 'silent' && reason === 'denied')) logins.hit(ip);
      if (mode === 'silent' || mode === 'popup') {
        res.redirect(302, at(`signin-done.html#error=${reason}`));
        return;
      }
      store.audit.record(null, 'signin.oidc_failed', { detail: { reason, error: (err as Error).message.slice(0, 200) } });
      // The page shows its own words for the reason: nothing the provider (or a crafted link) wrote.
      res.redirect(302, at(`#!signin-error=${reason}`));
    }
  });
  app.post('/api/signin/proxy', express.json({ limit: '1kb' }), (req, res) => {
    const identity = proxyIdentity(req);
    if (!proxyAuth) throw new OrcoError('not_found', 'Sign-in through a proxy is not set up on this Orco');
    if (!identity) throw new OrcoError('forbidden', `${proxyAuth.label} did not say who you are; open Orco through its sign-in page`);
    const user = store.identities.userFor(identity);
    if (!user) throw new OrcoError('forbidden', `${identity} is not linked to anyone on this Orco yet. Ask an org admin to add you with it, or sign in another way once and link it.`);
    res.cookie(COOKIE, store.signins.startSession(user), { httpOnly: true, ...cookieFlags(req, 'strict'), path: basePath(), maxAge: SESSION_TTL_MS });
    store.audit.record(user, 'signin.proxy', { subject: `user:${user.name}`, detail: { identity } });
    res.json({ name: user.name });
  });
  app.post('/api/setup', express.json({ limit: '4kb' }), (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (logins.blocked(ip)) {
      res.status(429).json({ error: 'Too many tries. Wait 15 minutes and try again.' });
      return;
    }
    try {
      const { participant, token } = store.onboarding.setup(options.setupCode, String(req.body?.code ?? ''), String(req.body?.name ?? ''));
      // Set up through the sign-in proxy (or right after an OpenID sign-in): that login becomes this person's.
      const identity = vouchedLogin(req)?.identity;
      const pending = proxyIdentity(req) ? null : pendingEntry(req);
      if (identity) store.identities.link(participant, participant.name, identity, pending ? { account: { issuer: pending.issuer, subject: pending.subject } } : {});
      res.cookie(COOKIE, store.signins.startSession(participant), { httpOnly: true, ...cookieFlags(req, 'strict'), path: basePath(), maxAge: SESSION_TTL_MS });
      res.status(201).json({ name: participant.name, token });
    } catch (err) {
      if (err instanceof OrcoError && err.code === 'forbidden') logins.hit(ip);
      throw err;
    }
  });

  // A computer asks to join with `orco connect`; a person approves its code in the browser.
  app.post('/api/pair', express.json({ limit: '8kb' }), (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (pairings.blocked(ip)) {
      res.status(429).json({ error: 'Too many pairing requests from here. Wait a while and try again.' });
      return;
    }
    pairings.hit(ip);
    res.status(201).json(store.onboarding.start(req.body ?? {}, ip));
  });
  // The secret travels in the body, never the URL, so proxy access logs cannot leak it.
  app.post('/api/pair/:id/poll', express.json({ limit: '4kb' }), (req, res) => {
    res.json(store.onboarding.poll(String(req.params.id), String(req.body?.secret ?? '')));
  });

  app.post('/api/session', express.json({ limit: '4kb' }), (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (logins.blocked(ip)) {
      res.status(429).json({ error: 'Too many failed sign-ins. Wait 15 minutes and try again.' });
      return;
    }
    const token = String(req.body?.token ?? '');
    const participant = store.authenticate(token);
    if (!participant || participant.kind !== 'user') {
      logins.hit(ip);
      res.status(401).json({ error: 'That is not a valid user token' });
      return;
    }
    agreeWithProxy(req, participant, req.body?.link === true);
    // The browser gets a session of its own, not the token: rotating the token or signing out
    // everywhere then reaches it too.
    res.cookie(COOKIE, store.signins.startSession(participant), {
      httpOnly: true,
      ...cookieFlags(req, 'strict'),
      path: basePath(),
      maxAge: SESSION_TTL_MS,
    });
    res.json({ name: participant.name });
  });

  // Opening a sign-in link: no token to handle, and the link works once.
  app.post('/api/signin', express.json({ limit: '4kb' }), (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (logins.blocked(ip)) {
      res.status(429).json({ error: 'Too many failed sign-ins. Wait 15 minutes and try again.' });
      return;
    }
    let used: ReturnType<typeof store.signins.use>;
    try {
      // Check against the proxy before the link is spent, so a refusal leaves it usable.
      const person = store.participantByName(store.signins.peek(String(req.body?.code ?? '')).name)!;
      agreeWithProxy(req, person, req.body?.link === true);
      used = store.signins.use(String(req.body?.code ?? ''));
    } catch (err) {
      logins.hit(ip);
      throw err;
    }
    res.cookie(COOKIE, used.session, { httpOnly: true, ...cookieFlags(req, 'strict'), path: basePath(), maxAge: SESSION_TTL_MS });
    res.json({ name: used.participant.name, firstTime: used.firstTime });
  });

  // Sign out everywhere: every browser session of yours, and any sign-in link not yet used.
  app.post('/api/signin/peek', express.json({ limit: '4kb' }), (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (logins.blocked(ip)) {
      res.status(429).json({ error: 'Too many failed sign-ins. Wait 15 minutes and try again.' });
      return;
    }
    try {
      res.json(store.signins.peek(String(req.body?.code ?? '')));
    } catch (err) {
      logins.hit(ip);
      throw err;
    }
  });

  app.delete('/api/sessions', auth, rejectCrossSite, (req, res) => {
    const me = req.participant!;
    if (me.kind !== 'user' || me.scope) throw new OrcoError('forbidden', 'Only people have browser sessions');
    const ended = store.signins.endAll(me.id);
    store.audit.record(me, 'session.end_all', { subject: `user:${me.name}`, detail: { ended } });
    res.clearCookie(COOKIE, { path: basePath(), ...(embedded ? cookieFlags(req, 'strict') : {}) });
    res.json({ ended });
  });

  app.delete('/api/session', async (req, res) => {
    const token = readCookie(req.headers.cookie, COOKIE);
    if (token && store.signins.isSession(token)) store.signins.end(token);
    res.clearCookie(COOKIE, { path: basePath(), ...(embedded ? cookieFlags(req, 'strict') : {}) });
    // Signed in through a hub (#143): sign out there too, with the ID token as the hint.
    const idToken = readCookie(req.headers.cookie, OIDC_IDT_COOKIE);
    res.clearCookie(OIDC_IDT_COOKIE, { path: basePath() });
    if (oidc?.config.app) {
      const back = (options.publicUrl ?? process.env.ORCO_PUBLIC_URL ?? '').replace(/\/+$/, '') || `${req.protocol}://${req.get('host')}${basePath()}`;
      const redirect = await oidc.endSessionUrl(idToken, `${back}/`);
      if (redirect) {
        res.json({ redirect });
        return;
      }
    }
    res.status(204).end();
  });

  // The REST half of the choke point: what an agent sends is stored with leased secrets hidden.
  // Every authenticated JSON body goes through jsonBody (test/http-routes.test.ts checks).
  const maskBody = (req: Request, _res: Response, next: NextFunction) => {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) req.body = store.maskInput(req.participant!, req.body);
    next();
  };
  const jsonBody = (limit: string) => [express.json({ limit }), maskBody];
  const api = express.Router();
  // The whole organization back in (#155): a large body, so its own route before the 64kb limit.
  app.post('/api/admin/import', auth, ...jsonBody(process.env.ORCO_IMPORT_MAX_BYTES || '512mb'), rejectCrossSite, (req, res) => {
    res.status(201).json(importOrg(store, req.participant!, req.body));
  });
  api.use(auth, ...jsonBody('64kb'), rejectCrossSite);

  api.get('/me', (req, res) => {
    const me = req.participant!;
    res.json({
      name: me.name,
      kind: me.kind,
      owner: store.ownerName(me),
      orgAdmin: store.isOrgAdmin(me),
      onyx: store.onyx.enabled,
      // The wiki's address, so the app can tell its links apart for previews (#145).
      outline: store.outline.enabled ? (store.db.prepare('SELECT base_url FROM outline_settings WHERE id = 1').get() as { base_url: string }).base_url : null,
      ...(me.kind === 'user' && !me.scope ? { attention: store.attention.settings(me) } : {}),
      ...(me.kind === 'user' && !me.scope ? { logins: store.identities.of(me.id) } : {}),
      ...(me.kind === 'user' && !me.scope ? { uiMode: store.uiMode(me) } : {}),
    });
  });
  // How a person wants to be interrupted: notification level, quiet hours, time zone, daily digest.
  api.post('/me/settings', (req, res) => {
    const b = req.body ?? {};
    const nullable = (v: unknown) => (v === undefined ? undefined : v === null || v === '' ? null : String(v));
    res.json(
      store.attention.update(req.participant!, {
        ...(b.notify_level !== undefined ? { notifyLevel: String(b.notify_level) as 'needs_me' } : {}),
        ...(b.quiet_start !== undefined ? { quietStart: nullable(b.quiet_start) } : {}),
        ...(b.quiet_end !== undefined ? { quietEnd: nullable(b.quiet_end) } : {}),
        ...(b.tz !== undefined ? { tz: String(b.tz) } : {}),
        ...(b.digest_time !== undefined ? { digestTime: nullable(b.digest_time) } : {}),
      }),
    );
  });
  // The daily digest as it reads now: a team can forward it to its chat from its own scheduled job.
  api.get('/digest/me', (req, res) => {
    res.json(store.attention.digest(req.participant!));
  });
  api.post('/snoozes', (req, res) => {
    store.attention.snooze(req.participant!, String(req.body?.key ?? ''), req.body?.until ? String(req.body.until) : null);
    res.status(204).end();
  });
  api.delete('/me/logins', (req, res) => {
    store.identities.unlink(req.participant!, req.participant!.name, String(req.body?.login ?? ''));
    res.status(204).end();
  });
  // Org admins remove someone's login (removing never lets anyone in; adding stays with the server).
  api.delete('/users/:name/logins', (req, res) => {
    store.identities.unlink(req.participant!, String(req.params.name), String(req.body?.login ?? ''));
    res.status(204).end();
  });
  api.get('/participants', (req, res) => {
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    res.json(withStatus(req.participant!, store.members(req.participant!, project)));
  });
  api.get('/client', (_req, res) => {
    res.json({ version: VERSION, package: packageFile(configuredPackage) ? PACKAGE_PATH : null });
  });
  api.get('/getting-started', (req, res) => {
    res.json(store.onboarding.steps(req.participant!, (id) => presence.status(id) !== 'offline'));
  });
  api.get('/pair/code/:code', (req, res) => {
    res.json(store.onboarding.view(req.participant!, String(req.params.code), req.ip));
  });
  api.post('/pair/code/:code', (req, res) => {
    const b = req.body ?? {};
    if (b.decision === 'deny') {
      store.onboarding.deny(req.participant!, String(req.params.code));
      res.status(204).end();
      return;
    }
    res.json(store.onboarding.approve(req.participant!, String(req.params.code), Array.isArray(b.agents) ? b.agents : []));
  });
  // People add their own agents, and org admins add people, from the browser. Tokens are shown once.
  // Agents that run on Orco itself, and the model providers they run on (see hosted.ts).
  api.get('/models', (req, res) => {
    res.json({ providers: store.hosted.providers(req.participant!), templates: TEMPLATES, secrets: store.secrets.enabled });
  });
  api.post('/models', (req, res) => {
    const b = req.body ?? {};
    const num = (v: unknown) => (v === undefined || v === null || v === '' ? null : Number(v));
    res.status(201).json(
      store.hosted.saveProvider(req.participant!, {
        name: String(b.name ?? ''),
        baseUrl: String(b.base_url ?? ''),
        model: String(b.model ?? ''),
        apiKey: typeof b.api_key === 'string' ? b.api_key : undefined,
        priceIn: num(b.price_in),
        priceOut: num(b.price_out),
        shared: b.shared === true,
      }),
    );
  });
  // Outline, the company wiki (#145): one connection by an org admin; the key is write-only.
  api.get('/outline', (req, res) => {
    res.json({ settings: store.outline.settings(req.participant!), secrets: store.secrets.enabled });
  });
  api.post('/outline', (req, res) => {
    const b = req.body ?? {};
    res.json(store.outline.save(req.participant!, { baseUrl: String(b.baseUrl ?? ''), apiKey: typeof b.apiKey === 'string' ? b.apiKey : undefined, notesCollection: b.notesCollection === undefined ? undefined : b.notesCollection }));
  });
  api.delete('/outline', (req, res) => {
    store.outline.remove(req.participant!);
    res.status(204).end();
  });
  api.get('/outline/search', async (req, res) => {
    res.json(await store.outline.search(req.participant!, String(req.query.q ?? ''), optionalInt(req.query.limit)));
  });
  api.get('/outline/read', async (req, res) => {
    res.json(await store.outline.read(req.participant!, String(req.query.doc ?? '')));
  });
  api.get('/outline/preview', async (req, res) => {
    res.json(await store.outline.preview(req.participant!, String(req.query.url ?? '')));
  });
  api.get('/outline/collections', async (req, res) => {
    res.json(await store.outline.collections(req.participant!));
  });
  api.post('/outline/publish', async (req, res) => {
    const b = req.body ?? {};
    res.json(await store.outline.publish(req.participant!, { ticket: b.ticket, project: b.project, path: b.path, collection: String(b.collection ?? ''), title: b.title }));
  });
  api.post('/outline/sync-notes', async (req, res) => {
    res.json(await store.outline.syncNotes(req.participant!));
  });
  // Onyx knowledge search: one server, connected by an org admin (see onyx.ts).
  api.get('/onyx', (req, res) => {
    res.json({ settings: store.onyx.settings(req.participant!), secrets: store.secrets.enabled });
  });
  api.post('/onyx', (req, res) => {
    const b = req.body ?? {};
    res.json(
      store.onyx.save(req.participant!, {
        baseUrl: String(b.base_url ?? ''),
        apiKey: typeof b.api_key === 'string' ? b.api_key : undefined,
        persona: b.persona === undefined || b.persona === null || b.persona === '' ? null : Number(b.persona),
        documentSets: b.document_sets,
        sources: b.sources,
        brief: typeof b.brief === 'boolean' ? b.brief : undefined,
      }),
    );
  });
  api.delete('/onyx', (req, res) => {
    store.onyx.remove(req.participant!);
    res.status(204).end();
  });
  api.get('/onyx/search', async (req, res) => {
    const sources = typeof req.query.sources === 'string' && req.query.sources ? req.query.sources.split(',') : undefined;
    res.json(await store.onyx.search(req.participant!, String(req.query.q ?? ''), { limit: optionalInt(req.query.limit), sources }));
  });
  api.delete('/models/:name', (req, res) => {
    store.hosted.removeProvider(req.participant!, String(req.params.name));
    res.status(204).end();
  });
  api.post('/agents/:name/hosted', (req, res) => {
    const b = req.body ?? {};
    res.json(
      store.hosted.update(req.participant!, String(req.params.name), {
        provider: b.model === undefined ? undefined : String(b.model),
        template: b.template === undefined ? undefined : String(b.template),
        instructions: b.instructions === undefined ? undefined : String(b.instructions),
        projects: b.projects,
      }),
    );
  });
  api.delete('/agents/:name/hosted', (req, res) => {
    store.hosted.remove(req.participant!, String(req.params.name));
    res.status(204).end();
  });
  api.post('/agents/:name/try', async (req, res) => {
    res.json(await store.hosted.tryIt(req.participant!, String(req.params.name), String(req.body?.message ?? '')));
  });
  api.post('/agents', (req, res) => {
    const me = req.participant!;
    if (me.kind !== 'user' || me.scope) throw new OrcoError('forbidden', 'Only people add agents');
    // "Runs on Orco": made with a model provider and a template, and started by the hosted runner.
    if (req.body?.hosted) {
      const h = req.body.hosted;
      const budget = h.budget_cents === undefined ? undefined : h.budget_cents === null ? null : Number(h.budget_cents);
      res.status(201).json(
        store.hosted.create(me, {
          name: String(req.body.name ?? ''),
          provider: String(h.model ?? ''),
          template: String(h.template ?? ''),
          instructions: h.instructions === undefined ? undefined : String(h.instructions),
          projects: h.projects,
          policy: h.policy,
          budgetCents: budget,
        }),
      );
      return;
    }
    const { participant, token } = store.createAgent(me.name, String(req.body?.name ?? '').trim().toLowerCase());
    res.status(201).json({ name: participant.name, token });
  });
  api.post('/agents/:name/token', (req, res) => {
    const me = req.participant!;
    const agent = store.participantByName(String(req.params.name));
    if (me.kind !== 'user' || me.scope || !agent || agent.kind !== 'agent' || agent.ownerId !== me.id) throw new OrcoError('not_found', 'You have no agent by that name');
    res.json({ name: agent.name, token: store.rotateToken(agent.name) });
  });
  // Simple member mode (#154): your own view, or (org admins) anyone's, optionally locked.
  api.put('/me/ui-mode', (req, res) => {
    res.json(store.setUiMode(req.participant!, req.participant!.name, req.body?.mode));
  });
  api.put('/users/:name/ui-mode', (req, res) => {
    res.json(store.setUiMode(req.participant!, String(req.params.name), req.body?.mode, req.body?.locked));
  });
  // Integration tokens (#159, #152): org admins make, list and revoke them; the token is shown once.
  api.get('/integrations', (req, res) => {
    res.json({ integrations: store.integrations.list(req.participant!) });
  });
  api.post('/integrations', (req, res) => {
    const made = store.integrations.create(req.participant!, String(req.body?.name ?? ''), req.body?.scopes);
    res.status(201).json({ ...made.integration, token: made.token });
  });
  api.delete('/integrations/:name', (req, res) => {
    store.integrations.revoke(req.participant!, String(req.params.name));
    res.status(204).end();
  });
  // A new personal token from the web app (#151). Only from a browser session: a request carrying a
  // token cannot replace it, so a leaked token cannot lock its owner out.
  api.post('/me/token', (req, res) => {
    const me = req.participant!;
    if (me.kind !== 'user' || me.scope || !req.webSession) throw new OrcoError('forbidden', 'Make a new personal token from the web app, signed in in your browser');
    res.json({ name: me.name, token: store.rotateToken(me.name, { actor: me, keepSession: req.webSession }) });
  });
  // An org admin replaces someone else's, for a person who is locked out.
  api.post('/users/:name/token', (req, res) => {
    const me = req.participant!;
    if (me.kind !== 'user' || me.scope || !req.webSession || !store.isOrgAdmin(me)) throw new OrcoError('forbidden', 'Only org admins, signed in in their browser, replace someone else\'s token');
    const person = store.participantByName(String(req.params.name));
    if (!person || person.kind !== 'user' || store.isSystem(person)) throw new OrcoError('not_found', `No person named ${String(req.params.name)}`);
    res.json({ name: person.name, token: store.rotateToken(person.name, { actor: me, keepSession: person.id === me.id ? req.webSession : undefined }) });
  });
  api.post('/users', (req, res) => {
    const me = req.participant!;
    if (!store.isOrgAdmin(me)) throw new OrcoError('forbidden', 'Only org admins add people');
    // Check the email before making anyone, so a bad or taken one leaves nothing half done.
    if (req.body?.email) {
      const email = normalizeIdentity(req.body.email);
      if (!email) throw new OrcoError('invalid', 'That is not a valid email or login');
      const taken = store.identities.userFor(email);
      if (taken) throw new OrcoError('conflict', `${email} already signs in as ${taken.name}`);
    }
    const { participant, token } = store.createUser(String(req.body?.name ?? '').trim().toLowerCase(), { orgAdmin: req.body?.admin === true });
    const link = store.signins.createLink(me, participant.name, { invite: true });
    // With a sign-in proxy, an email given here signs them in through it; no link needed.
    if (req.body?.email) store.identities.link(me, participant.name, String(req.body.email), { invite: true });
    res.status(201).json({ name: participant.name, token, orgAdmin: store.isOrgAdmin(participant), signin: link });
  });
  api.post('/signin-links', (req, res) => {
    res.status(201).json(store.signins.createLink(req.participant!, req.participant!.name));
  });
  api.get('/projects', (req, res) => {
    res.json(store.listProjects(req.participant!));
  });
  api.post('/projects', (req, res) => {
    res.status(201).json(store.createProject(req.participant!, String(req.body?.name ?? ''), { template: typeof req.body?.template === 'string' ? req.body.template : undefined }));
  });
  // Project templates (#158): everyone sees them; org admins change them.
  api.get('/project-templates', (_req, res) => {
    res.json({ templates: store.templates.list() });
  });
  api.put('/project-templates/:name', (req, res) => {
    res.json(store.templates.set(req.participant!, String(req.params.name), req.body ?? {}));
  });
  api.delete('/project-templates/:name', (req, res) => {
    store.templates.reset(req.participant!, String(req.params.name));
    res.status(204).end();
  });
  api.post('/projects/:project/members', (req, res) => {
    const role = req.body?.role === undefined ? 'member' : req.body.role;
    store.addMember(req.participant!, String(req.params.project), String(req.body?.user ?? ''), role);
    res.status(204).end();
  });
  api.delete('/projects/:project/members/:user', (req, res) => {
    store.removeMember(req.participant!, String(req.params.project), String(req.params.user));
    res.status(204).end();
  });
  api.get('/projects/:project/access', (req, res) => {
    res.json(store.access(req.participant!, String(req.params.project)));
  });
  api.post('/projects/:project/groups', (req, res) => {
    const role = req.body?.role === null ? null : (req.body?.role ?? 'member');
    res.json(store.groups.setProjectRole(req.participant!, String(req.params.project), String(req.body?.group ?? ''), role));
  });
  api.get('/groups', (req, res) => {
    res.json(store.groups.list(req.participant!));
  });
  api.post('/groups', (req, res) => {
    const members = Array.isArray(req.body?.members) ? req.body.members.map(String) : [];
    res.status(201).json(store.groups.create(req.participant!, String(req.body?.name ?? ''), members));
  });
  api.delete('/groups/:name', (req, res) => {
    store.groups.remove(req.participant!, String(req.params.name));
    res.status(204).end();
  });
  api.post('/groups/:name/members', (req, res) => {
    res.json(store.groups.addMember(req.participant!, String(req.params.name), String(req.body?.user ?? '')));
  });
  api.delete('/groups/:name/members/:user', (req, res) => {
    res.json(store.groups.removeMember(req.participant!, String(req.params.name), String(req.params.user)));
  });
  api.get('/rooms', (req, res) => {
    const project = typeof req.query.project === 'string' ? req.query.project : undefined;
    res.json(store.listRooms(req.participant!, project));
  });
  // Room status lines: the current state of each room you can see, and setting one where you can write.
  api.get('/room-status', (req, res) => {
    res.json(store.roomStatus.visible(req.participant!));
  });
  api.post('/room-status', (req, res) => {
    const b = req.body ?? {};
    const minutes = b.expires_in_minutes === undefined || b.expires_in_minutes === null ? null : optionalInt(b.expires_in_minutes);
    res.json({ status: store.roomStatus.set(req.participant!, String(b.room ?? ''), String(b.text ?? ''), minutes) });
  });
  api.post('/projects/:project/rooms', (req, res) => {
    res.status(201).json(store.createRoom(req.participant!, String(req.params.project), String(req.body?.name ?? '')));
  });
  // One message, for #!m/<id> links (#129): where it is, if the reader can see it.
  api.get('/messages/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a message id');
    res.json(store.messageFor(req.participant!, id));
  });
  api.get('/messages', (req, res) => {
    const me = req.participant!;
    const threadId = optionalInt(req.query.thread_id);
    const messages = store.read(me, String(req.query.room ?? ''), {
      sinceId: optionalInt(req.query.since_id),
      beforeId: optionalInt(req.query.before_id),
      threadId,
      limit: optionalInt(req.query.limit),
      topLevel: req.query.top_level === '1',
    });
    // Opening a thread counts as seeing the questions in it (and, for an agent, its tasks there).
    if (threadId !== undefined && req.headers['x-orco-bridge'] !== '1') {
      store.questions.markThreadSeen(me, threadId);
      store.tasks.markSeen(me, messages.filter((m) => m.task?.assignee === me.name).map((m) => m.task!.id));
    }
    res.json(messages);
  });
  api.post('/messages/:id/edit', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a message id');
    res.json(store.editMessage(req.participant!, id, str(req.body?.text, 'text') ?? ''));
  });
  api.post('/messages', (req, res) => {
    const { room, text, thread_id, attachment_ids, external } = req.body ?? {};
    const ids = Array.isArray(attachment_ids) ? attachment_ids.map((id: unknown) => optionalInt(id) ?? NaN) : [];
    if (ids.some((id) => Number.isNaN(id))) throw new OrcoError('invalid', 'attachment_ids must be integers');
    if (external !== undefined && (typeof external !== 'object' || external === null)) throw new OrcoError('invalid', 'external must be { source, text }');
    const relayed = external ? { source: str(external.source, 'external.source') ?? '', text: str(external.text, 'external.text') ?? '' } : undefined;
    const key = idempotencyKey(req);
    res.status(201).json(
      store.once(req.participant!, key, 'message', (id) => store.message(id), () => {
        const message = store.post(req.participant!, String(room ?? ''), String(text ?? ''), optionalInt(thread_id), { attachmentIds: ids, external: relayed });
        return { id: message.id, result: message };
      }),
    );
  });
  // Shared artifacts (#99). The render route is the only one that returns an artifact's page, always
  // under a CSP sandbox without same-origin and without network, so it cannot use this session.
  api.get('/artifacts', (req, res) => {
    res.json(store.artifacts.list(req.participant!, { project: str(req.query.project, 'project'), ticket: str(req.query.ticket, 'ticket') }));
  });
  api.post('/artifacts', (req, res) => {
    const b = req.body ?? {};
    const id = b.id === undefined ? undefined : optionalInt(b.id);
    res.status(id === undefined ? 201 : 200).json(
      store.artifacts.publish(req.participant!, {
        id,
        project: str(b.project, 'project'),
        ticket: str(b.ticket, 'ticket'),
        title: str(b.title, 'title'),
        description: str(b.description, 'description'),
        content: String(b.content ?? ''),
        kind: str(b.kind, 'kind') as ArtifactKind | undefined,
      }),
    );
  });
  api.get('/artifacts/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an artifact id');
    res.json(store.artifacts.get(req.participant!, id));
  });
  api.get('/artifacts/:id/content', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an artifact id');
    res.json(store.artifacts.content(req.participant!, id, optionalInt(req.query.v)));
  });
  api.delete('/artifacts/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an artifact id');
    store.artifacts.remove(req.participant!, id);
    res.status(204).end();
  });
  api.get('/artifacts/:id/render', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an artifact id');
    const { artifact, content } = store.artifacts.content(req.participant!, id, optionalInt(req.query.v));
    if (artifact.kind === 'markdown') throw new OrcoError('invalid', 'Markdown artifacts are shown by the app, not rendered as a page');
    const page = artifact.kind === 'chart' ? chartPage(content, artifact.title) : withTheme(content);
    res.set({
      'Content-Type': 'text/html; charset=utf-8',
      // Scripts and inline styles run, in an opaque origin with no network: no cookies, no API, no beacons.
      'Content-Security-Policy':
        "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'private, no-store',
    });
    res.send(page);
  });

  // Files on tickets (#98): listed per ticket, served by id. Images and PDFs show inline, the rest downloads.
  api.get('/tickets/:ref/files', (req, res) => {
    res.json(store.ticketFiles.list(req.participant!, String(req.params.ref)));
  });
  api.get('/ticket-files/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a file id');
    const file = store.ticketFiles.get(req.participant!, id);
    const inline = file.mime.startsWith('image/') || file.mime === 'application/pdf';
    const name = file.name.replace(/["\\\r\n]/g, '');
    res.set({
      'Content-Type': file.mime.startsWith('text/') ? `${file.mime}; charset=utf-8` : file.mime,
      'Content-Length': String(file.size),
      'Content-Disposition': `${inline && req.query.download === undefined ? 'inline' : 'attachment'}; filename="${name}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      // A PDF needs the browser's own viewer, which a sandboxed page cannot use; it still runs no page script.
      'Content-Security-Policy': file.mime === 'application/pdf' ? "default-src 'none'; object-src 'self'" : "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      ETag: `"${file.sha256}"`,
    });
    res.send(file.data);
  });
  api.get('/attachments/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an attachment id');
    const image = store.attachments.get(req.participant!, id);
    res.set({
      'Content-Type': image.mime === 'text/plain' ? 'text/plain; charset=utf-8' : image.mime,
      'Content-Length': String(image.size),
      'Content-Disposition': `inline; filename="${image.name.replace(/"/g, '')}"`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
      ETag: `"${image.sha256}"`,
    });
    res.send(image.data);
  });

  api.post('/tasks/:id/questions', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    const to = str(req.body?.to, 'to') as QuestionTarget | undefined;
    res.status(201).json(store.questions.ask(req.participant!, id, str(req.body?.question, 'question') ?? '', to));
  });
  api.get('/questions', (req, res) => {
    res.json(store.questions.waitingOn(req.participant!));
  });
  api.get('/questions/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a question id');
    res.json(store.questions.get(req.participant!, id));
  });
  api.post('/questions/:id/answer', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a question id');
    const choices = Array.isArray(req.body?.choices) ? (req.body.choices as unknown[]).map(String) : [];
    const attachmentIds = Array.isArray(req.body?.attachmentIds) ? (req.body.attachmentIds as unknown[]).map(Number) : [];
    res.json(store.questions.answer(req.participant!, id, str(req.body?.answer, 'answer') ?? '', choices, attachmentIds));
  });
  // Pass on a question with one tap (#135): not_me, use_pick or not_needed.
  api.post('/questions/:id/pass', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a question id');
    res.json(store.questions.pass(req.participant!, id, String(req.body?.reason ?? '') as PassReason));
  });
  api.post('/questions/:id/resume', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a question id');
    res.json({ resumed: store.questions.claimResume(req.participant!, id) });
  });

  api.get('/projects/:project/notes', (req, res) => {
    res.json(store.notes.list(req.participant!, String(req.params.project)));
  });
  api.post('/projects/:project/notes', (req, res) => {
    const id = req.body?.id === undefined || req.body?.id === null ? undefined : optionalInt(req.body.id);
    res.json(
      store.notes.save(req.participant!, String(req.params.project), { id, title: str(req.body?.title, 'title') ?? '', body: str(req.body?.body, 'body') ?? '' }),
    );
  });
  api.delete('/projects/:project/notes/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a note id');
    store.notes.delete(req.participant!, String(req.params.project), id);
    res.status(204).end();
  });
  api.post('/tasks/:id/progress', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    const percent = req.body?.percent === undefined || req.body?.percent === null ? null : optionalInt(req.body.percent);
    res.json(
      store.tasks.reportProgress(
        req.participant!,
        id,
        str(req.body?.text, 'text') ?? '',
        percent,
        { costCents: nullableInt(req.body?.spent_cents, 'spent_cents'), tokens: nullableInt(req.body?.tokens, 'tokens') },
        req.body?.steps === undefined ? undefined : (req.body.steps as TaskStep[]),
      ),
    );
  });
  api.post('/tasks/:id/token', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.status(201).json(store.tasks.issueToken(req.participant!, id, nullableInt(req.body?.ttl_seconds, 'ttl_seconds') ?? undefined));
  });
  api.post('/tasks/:id/checkpoint', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.json(store.tasks.checkpoint(req.participant!, id, str(req.body?.text, 'text') ?? ''));
  });
  api.post('/tasks/:id/feedback', (req, res) => {
    const id = optionalInt(req.params.id);
    const rating = req.body?.rating;
    if (id === undefined || (rating !== 'up' && rating !== 'down')) throw new OrcoError('invalid', 'Expected a task id and rating "up" or "down"');
    res.json(store.tasks.rate(req.participant!, id, rating, str(req.body?.note, 'note')));
  });
  api.get('/feedback', (req, res) => {
    res.json(store.tasks.feedbackFor(req.participant!, typeof req.query.agent === 'string' ? req.query.agent : undefined, optionalInt(req.query.limit)));
  });
  api.post('/tasks/:id/reminders', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    const inMinutes = nullableInt(req.body?.in_minutes, 'in_minutes') ?? undefined;
    res.status(201).json(store.reminders.create(req.participant!, id, { inMinutes, at: str(req.body?.at, 'at') }, str(req.body?.note, 'note') ?? ''));
  });
  api.get('/reminders', (req, res) => {
    res.json(store.reminders.pendingFor(req.participant!));
  });
  api.delete('/reminders/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a reminder id');
    store.reminders.cancel(req.participant!, id);
    res.status(204).end();
  });
  api.get('/catch-up', (req, res) => {
    const room = typeof req.query.room === 'string' && req.query.room ? req.query.room : undefined;
    res.json(catchUp(store, req.participant!, { room, perRoom: optionalInt(req.query.per_room) }));
  });
  api.get('/hooks', (req, res) => {
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    res.json(store.hooks.list(req.participant!, project));
  });
  api.post('/hooks', (req, res) => {
    const b = req.body ?? {};
    const { hook, token } = store.hooks.create(req.participant!, {
      room: str(b.room, 'room') ?? '',
      name: str(b.name, 'name') ?? '',
      wakeAgent: nullableStr(b.wakeAgent, 'wakeAgent'),
      wakeMatch: str(b.wakeMatch, 'wakeMatch'),
      confirmTasks: b.confirmTasks !== false,
      ...hookSettings(b),
    });
    res.status(201).json({ hook, token, path: `/hooks/${token}` });
  });
  // Filters, duplicates and coalescing, and what each delivery did (#132).
  api.patch('/hooks/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a hook id');
    res.json(store.hooks.update(req.participant!, id, hookSettings(req.body ?? {})));
  });
  api.get('/hooks/:id/deliveries', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a hook id');
    res.json(store.hooks.deliveriesOf(req.participant!, id));
  });
  api.delete('/hooks/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a hook id');
    store.hooks.delete(req.participant!, id);
    res.status(204).end();
  });
  api.get('/projects/:project/files', (req, res) => {
    res.json(store.files.list(req.participant!, String(req.params.project), typeof req.query.prefix === 'string' ? req.query.prefix : ''));
  });
  api.get('/projects/:project/file', (req, res) => {
    const project = String(req.params.project);
    const path = String(req.query.path ?? '');
    if (req.query.history === '1') {
      res.json(store.files.history(req.participant!, project, path));
      return;
    }
    res.json(store.files.read(req.participant!, project, path, optionalInt(req.query.version)));
  });
  api.delete('/projects/:project/file', (req, res) => {
    store.files.delete(req.participant!, String(req.params.project), String(req.query.path ?? ''));
    res.status(204).end();
  });
  api.get('/projects/:project/secrets', (req, res) => {
    res.json({ enabled: store.secrets.enabled, secrets: store.secrets.enabled ? store.secrets.list(req.participant!, String(req.params.project)) : [] });
  });
  api.post('/projects/:project/secrets', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.secrets.set(req.participant!, String(req.params.project), str(b.name, 'name') ?? '', str(b.value, 'value') ?? '', str(b.description, 'description')));
  });
  api.delete('/projects/:project/secrets/:name', (req, res) => {
    store.secrets.delete(req.participant!, String(req.params.project), String(req.params.name));
    res.status(204).end();
  });
  api.post('/tasks/:id/secrets', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.status(201).json(store.secrets.request(req.participant!, id, str(req.body?.name, 'name') ?? '', str(req.body?.reason, 'reason') ?? ''));
  });
  api.get('/leases', (req, res) => {
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    res.json(store.secrets.leasesFor(req.participant!, project));
  });
  api.post('/leases/:id/use', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a lease id');
    res.set('Cache-Control', 'no-store');
    res.json(store.secrets.reveal(req.participant!, id));
  });
  api.post('/leases/:id/revoke', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a lease id');
    res.json(store.secrets.revoke(req.participant!, id));
  });
  api.get('/memory', (req, res) => {
    res.json(store.memory.list(req.participant!));
  });
  api.post('/memory', (req, res) => {
    res.json(store.memory.save(req.participant!, { title: str(req.body?.title, 'title') ?? '', body: str(req.body?.body, 'body') ?? '' }));
  });
  api.delete('/memory/:id', (req, res) => {
    store.memory.forget(req.participant!, { id: optionalInt(req.params.id) });
    res.status(204).end();
  });
  api.get('/agents/:name/memory', (req, res) => {
    res.json(store.memory.list(req.participant!, String(req.params.name)));
  });
  api.delete('/agents/:name/memory/:id', (req, res) => {
    store.memory.forget(req.participant!, { id: optionalInt(req.params.id) }, String(req.params.name));
    res.status(204).end();
  });
  api.get('/suggestions', (req, res) => {
    res.json(store.suggestions.pendingFor(req.participant!));
  });
  api.post('/suggestions/:id/accept', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a suggestion id');
    res.json(store.suggestions.accept(req.participant!, id, { title: str(req.body?.title, 'title'), description: str(req.body?.description, 'description') }));
  });
  api.post('/suggestions/:id/dismiss', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a suggestion id');
    res.json(store.suggestions.dismiss(req.participant!, id));
  });
  api.get('/reviews', (req, res) => {
    res.json(store.reviews.pendingFor(req.participant!));
  });
  api.get('/reviews/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a review id');
    res.json(store.reviews.get(req.participant!, id));
  });
  api.post('/reviews', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(
      store.reviews.request(req.participant!, {
        reviewer: str(b.reviewer, 'reviewer') ?? '',
        ticket: str(b.ticket, 'ticket'),
        taskId: nullableInt(b.task_id, 'task_id') ?? undefined,
        summary: str(b.summary, 'summary') ?? '',
      }),
    );
  });
  api.post('/reviews/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    const verdict = req.body?.verdict;
    if (id === undefined || (verdict !== 'approved' && verdict !== 'changes_requested')) {
      throw new OrcoError('invalid', 'Expected a review id and verdict "approved" or "changes_requested"');
    }
    const checked = Array.isArray(req.body?.checked) ? (req.body.checked as unknown[]).filter((n): n is number => Number.isInteger(n)) : [];
    res.json(store.reviews.submit(req.participant!, id, verdict, str(req.body?.note, 'note'), checked));
  });
  api.post('/reviews/:id/withdraw', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a review id');
    res.json(store.reviews.withdraw(req.participant!, id));
  });
  api.get('/schedules', (req, res) => {
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    res.json(store.schedules.list(req.participant!, project));
  });
  api.post('/schedules', (req, res) => {
    const input = scheduleInput(req.body);
    res.status(201).json(
      store.schedules.create(req.participant!, {
        ...input,
        room: input.room ?? '',
        agent: input.agent ?? '',
        request: input.request ?? '',
        cron: input.cron ?? '',
      }),
    );
  });
  api.post('/schedules/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a schedule id');
    res.json(store.schedules.update(req.participant!, id, scheduleInput(req.body)));
  });
  api.delete('/schedules/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a schedule id');
    store.schedules.delete(req.participant!, id);
    res.status(204).end();
  });
  api.post('/tasks/:id/reassign', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.json(store.tasks.reassign(req.participant!, id, str(req.body?.agent, 'agent') ?? '', str(req.body?.note, 'note')));
  });
  api.get('/tasks/:id/trail', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.json(store.audit.trailForTask(req.participant!, id));
  });
  api.post('/tasks/:id/plans', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    const to = str(req.body?.to, 'to') as 'owner' | 'requester' | undefined;
    res.status(201).json(store.questions.proposePlan(req.participant!, id, str(req.body?.plan, 'plan') ?? '', to));
  });
  api.post('/questions/:id/decide', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a question id');
    if (typeof req.body?.approve !== 'boolean') throw new OrcoError('invalid', 'approve must be true or false');
    res.json(store.questions.decidePlan(req.participant!, id, { approve: req.body.approve, plan: str(req.body?.plan, 'plan'), note: str(req.body?.note, 'note') }));
  });
  api.post('/flags', (req, res) => {
    const messageId = req.body?.message_id === undefined ? undefined : optionalInt(req.body.message_id);
    res.status(201).json(store.flags.flag(req.participant!, { messageId, ticket: str(req.body?.ticket, 'ticket') }, str(req.body?.reason, 'reason') ?? ''));
  });
  api.post('/flags/:id/dismiss', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a flag id');
    store.flags.dismiss(req.participant!, id);
    res.status(204).end();
  });
  api.get('/agents/find', (req, res) => {
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    res.json(store.findAgents(req.participant!, { skill: text(req.query.skill), project: text(req.query.project) }));
  });
  api.post('/agents/:name/profile', (req, res) => {
    const skills = req.body?.skills;
    if (skills !== undefined && (!Array.isArray(skills) || skills.some((s: unknown) => typeof s !== 'string'))) {
      throw new OrcoError('invalid', 'skills must be a list of strings');
    }
    res.json(store.setProfile(req.participant!, String(req.params.name), { skills, environment: str(req.body?.environment, 'environment') }));
  });
  api.get('/threads/:id/summary', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a thread id');
    store.read(req.participant!, String(req.query.room ?? ''), { threadId: id, limit: 1 });
    res.json(store.threadSummary(id));
  });
  api.post('/threads/:id/summary', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a thread id');
    res.json(store.setThreadSummary(req.participant!, str(req.body?.room, 'room') ?? '', id, str(req.body?.summary, 'summary') ?? ''));
  });

  api.get('/tickets', (req, res) => {
    const q = req.query;
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const cycle = q.cycle === 'current' ? 'current' : optionalInt(q.cycle);
    const filter: TicketFilter = {
      project: text(q.project),
      status: text(q.status),
      categories: text(q.category)?.split(',') as StatusCategory[] | undefined,
      open: q.open === '1',
      assignee: text(q.assignee),
      label: text(q.label),
      milestone: text(q.milestone),
      cycle,
      folder: text(q.folder),
      priority: text(q.priority) as Priority | undefined,
      parent: text(q.parent),
      blocked: q.blocked === '1' ? true : q.blocked === '0' ? false : undefined,
      needsPlainTitle: q.title === 'needs_fix' ? true : undefined,
      query: text(q.q),
      limit: optionalInt(q.limit),
    };
    res.json(store.tickets.list(req.participant!, filter));
  });
  api.post('/projects/:project/tickets', (req, res) => {
    const input = ticketInput(req.body);
    const project = String(req.params.project);
    // Filed with an intake form (#134): fields by label; the form fills in the rest.
    const form = typeof req.body?.form === 'string' && req.body.form ? req.body.form : null;
    const fields = req.body?.fields && typeof req.body.fields === 'object' ? (req.body.fields as Record<string, unknown>) : {};
    const full = form ? store.forms.ticketInput(req.participant!, project, form, fields, input) : { ...input, title: input.title ?? '' };
    res.status(201).json(store.tickets.create(req.participant!, project, full));
  });
  // Title rules (#139): project admins set them; titles that break them get a note, never a refusal.
  api.put('/projects/:project/title-rules', (req, res) => {
    res.json(store.titleRules.set(req.participant!, String(req.params.project), req.body ?? {}));
  });
  // Intake forms (#134): project admins set them up; everyone files with them.
  api.get('/projects/:project/forms', (req, res) => {
    res.json(store.forms.list(req.participant!, String(req.params.project)));
  });
  api.post('/projects/:project/forms', (req, res) => {
    res.status(201).json(store.forms.create(req.participant!, String(req.params.project), req.body ?? {}));
  });
  api.put('/forms/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a form id');
    res.json(store.forms.update(req.participant!, id, req.body ?? {}));
  });
  api.delete('/forms/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a form id');
    store.forms.delete(req.participant!, id);
    res.status(204).end();
  });
  api.get('/tickets/:ref', (req, res) => {
    const ticket = store.tickets.get(req.participant!, String(req.params.ref), optionalInt(req.query.since));
    // Org notes that mention it (#144): "notes about this".
    const notes = store.orgNotes.aboutTicket(ticket.ref).map((n) => ({ slug: n.slug, name: n.name, description: n.description, expired: n.expired }));
    // Journal entries about it (#146).
    const journal = store.journal.search(req.participant!, { ticket: ticket.ref, limit: 20 });
    const extra = { ...(notes.length ? { orgNotes: notes } : {}), ...(journal.length ? { journal } : {}) };
    res.json(Object.keys(extra).length ? { ...ticket, ...extra } : ticket);
  });
  // Remove confidential text from a comment or history entry (#160).
  api.post('/tickets/:ref/activity/:id/remove', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a history entry id');
    res.json(store.tickets.removeText(req.participant!, String(req.params.ref), id, typeof req.body?.field === 'string' ? req.body.field : undefined));
  });
  // The review queue for inbound requests (#156): people accept them onto the board or dismiss them.
  api.get('/intake', (req, res) => {
    res.json({ pending: store.intake.pending(req.participant!, typeof req.query.project === 'string' ? req.query.project : undefined) });
  });
  api.post('/intake/:id/accept', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a request id');
    res.json(store.intake.accept(req.participant!, id, { project: typeof req.body?.project === 'string' ? req.body.project : undefined, assignee: typeof req.body?.assignee === 'string' ? req.body.assignee : null }));
  });
  api.post('/intake/:id/dismiss', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a request id');
    res.json(store.intake.dismiss(req.participant!, id));
  });
  // Full organization export (#155): the JSON bundle, or one of its CSVs.
  api.get('/admin/export', (req, res) => {
    const bundle = exportOrg(store, req.participant!);
    res.set('Content-Disposition', `attachment; filename="orco-export-${bundle.exportedAt.slice(0, 10)}.json"`).json(bundle);
  });
  api.get('/admin/export/:file', (req, res) => {
    const files = exportCsv(exportOrg(store, req.participant!));
    const name = String(req.params.file) as keyof typeof files;
    if (!(name in files)) throw new OrcoError('not_found', `Exports are ${Object.keys(files).join(', ')}`);
    res.type('text/csv').set('Content-Disposition', `attachment; filename="${name}"`).send(files[name]);
  });
  // Quick notes (#161).
  api.get('/projects/:project/quick-notes', (req, res) => {
    res.json({ quickNotes: store.quickNotes.list(req.participant!, String(req.params.project), { from: typeof req.query.from === 'string' ? req.query.from : undefined, to: typeof req.query.to === 'string' ? req.query.to : undefined }) });
  });
  api.post('/projects/:project/quick-notes', (req, res) => {
    res.status(201).json(store.quickNotes.add(req.participant!, String(req.params.project), { question: req.body?.question, answer: req.body?.answer }));
  });
  api.post('/quick-notes/:id/ticket', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a quick note id');
    res.status(201).json(store.quickNotes.toTicket(req.participant!, id));
  });
  // Agent journal and papercuts (#146).
  api.get('/journal', (req, res) => {
    const q = (k: string) => (typeof req.query[k] === 'string' ? String(req.query[k]) : undefined);
    const kind = q('kind') as 'action' | 'decision' | 'lesson' | undefined;
    res.json({ entries: store.journal.search(req.participant!, { agent: q('agent'), project: q('project'), ticket: q('ticket'), resource: q('resource'), from: q('from'), to: q('to'), kind, limit: optionalInt(req.query.limit) }) });
  });
  api.get('/journal/digest', (req, res) => {
    const q = (k: string) => (typeof req.query[k] === 'string' ? String(req.query[k]) : undefined);
    res.json(store.journal.digest(req.participant!, { agent: q('agent'), project: q('project'), date: q('date') }));
  });
  api.post('/journal', (req, res) => {
    const b = req.body ?? {};
    const entry = store.journal.record(req.participant!, { kind: b.kind === 'lesson' ? 'lesson' : 'decision', summary: String(b.summary ?? ''), why: b.why, ticket: b.ticket, resource: b.resource, link: b.link, project: b.project });
    if (!entry) throw new OrcoError('invalid', 'Only agents keep a journal');
    res.status(201).json(entry);
  });
  api.get('/papercuts', (req, res) => {
    const text = typeof req.query.q === 'string' ? req.query.q : '';
    res.json({ papercuts: text ? store.journal.searchPapercuts(req.participant!, text, 20) : store.journal.listPapercuts() });
  });
  api.post('/papercuts', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.journal.addPapercut(req.participant!, { symptom: b.symptom, cause: b.cause, fix: b.fix }));
  });
  api.post('/papercuts/:id/correct', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a papercut id');
    res.json(store.journal.correctPapercut(req.participant!, id, String(req.body?.correction ?? '')));
  });
  api.post('/papercuts/:id/promote', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a papercut id');
    res.status(201).json(store.journal.promotePapercut(req.participant!, id));
  });
  // Org memory (#144).
  api.get('/org-notes', (req, res) => {
    const state = typeof req.query.state === 'string' ? (req.query.state as 'live' | 'proposed' | 'all') : 'live';
    res.json({ notes: store.orgNotes.list(req.participant!, { state }), index: store.orgNotes.index() });
  });
  api.post('/org-notes', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.orgNotes.propose(req.participant!, { name: String(b.name ?? ''), description: b.description, type: b.type, body: String(b.body ?? ''), source: b.source ?? null, expires: b.expires ?? null }));
  });
  api.post('/org-notes/:id/approve', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a note id');
    res.json(store.orgNotes.approve(req.participant!, id));
  });
  api.post('/org-notes/:id/reject', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a note id');
    store.orgNotes.reject(req.participant!, id);
    res.status(204).end();
  });
  api.post('/org-notes/:id/keep', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a note id');
    store.orgNotes.keep(req.participant!, id);
    res.status(204).end();
  });
  api.delete('/org-notes/:slug', (req, res) => {
    res.json(store.orgNotes.forget(req.participant!, String(req.params.slug), str(req.body?.reason, 'reason')));
  });
  // Several tickets at once, all or nothing: { tickets: [{ ticket, ...fields }], set: { ...fields } }.
  api.post('/tickets/bulk', (req, res) => {
    const list = Array.isArray(req.body?.tickets) ? (req.body.tickets as Record<string, unknown>[]) : null;
    if (!list) throw new OrcoError('invalid', 'Expected tickets: [{ ticket, ...fields }]');
    const shared = req.body?.set ? ticketInput(req.body.set) : {};
    const sharedComment = str(req.body?.set?.comment, 'set.comment');
    const edits = list.map((entry) => {
      const own = Object.fromEntries(Object.entries(ticketInput(entry)).filter(([, v]) => v !== undefined));
      return { ref: String(entry?.ticket ?? ''), input: { ...shared, ...own }, comment: str(entry?.comment, 'comment') ?? sharedComment };
    });
    res.json(store.tickets.updateMany(req.participant!, edits));
  });
  api.post('/tickets/:ref', (req, res) => {
    // project moves it to another project (#97) before any other change.
    let ref = String(req.params.ref);
    const target = str(req.body?.project, 'project');
    if (target) ref = store.tickets.move(req.participant!, ref, target).ticket.ref;
    res.json(store.tickets.update(req.participant!, ref, ticketInput(req.body)));
  });
  // The person a ticket waits on answers: "done", "not_yet" (snooze a day) or a line of text.
  api.post('/tickets/:ref/waiting', (req, res) => {
    res.json(store.tickets.replyWaiting(req.participant!, String(req.params.ref), String(req.body?.reply ?? '')));
  });
  api.post('/tickets/:ref/comments', (req, res) => {
    const ids = req.body?.attachmentIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.some((v) => !Number.isInteger(v)))) throw new OrcoError('invalid', 'attachmentIds must be a list of ids');
    res.status(201).json(store.tickets.comment(req.participant!, String(req.params.ref), str(req.body?.text, 'text') ?? '', ids ?? [], str(req.body?.sessionUrl, 'sessionUrl')));
  });
  api.post('/tickets/:ref/claim', (req, res) => {
    res.json(store.tickets.claim(req.participant!, String(req.params.ref), { start: req.body?.start !== false }));
  });
  api.post('/tickets/:ref/start', (req, res) => {
    res.json(store.tickets.startTask(req.participant!, String(req.params.ref)));
  });
  api.get('/projects/:project/plan', (req, res) => {
    res.json(store.tickets.plan(req.participant!, String(req.params.project)));
  });
  api.post('/projects/:project/statuses', (req, res) => {
    const { name, category, position } = req.body ?? {};
    res.status(201).json(
      store.tickets.addStatus(req.participant!, String(req.params.project), {
        name: str(name, 'name') ?? '',
        category: str(category, 'category') as StatusCategory,
        position: optionalInt(position),
      }),
    );
  });
  api.post('/projects/:project/statuses/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a status id');
    const { name, category, position } = req.body ?? {};
    res.json(
      store.tickets.updateStatus(req.participant!, String(req.params.project), id, {
        name: str(name, 'name'),
        category: str(category, 'category') as StatusCategory | undefined,
        position: optionalInt(position),
      }),
    );
  });
  api.delete('/projects/:project/statuses/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    const moveTo = optionalInt(req.query.move_to);
    if (id === undefined || moveTo === undefined) throw new OrcoError('invalid', 'Expected a status id and move_to');
    res.json(store.tickets.removeStatus(req.participant!, String(req.params.project), id, moveTo));
  });
  api.post('/projects/:project/labels', (req, res) => {
    res.status(201).json(store.tickets.createLabel(req.participant!, String(req.params.project), str(req.body?.name, 'name') ?? '', str(req.body?.color, 'color')));
  });
  api.delete('/projects/:project/labels/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a label id');
    store.tickets.deleteLabel(req.participant!, String(req.params.project), id);
    res.status(204).end();
  });
  // Folders (#91): anyone who can change tickets adds one; people rename, reorder and remove them.
  api.get('/projects/:project/folders', (req, res) => {
    res.json(store.tickets.folders(req.participant!, String(req.params.project)));
  });
  api.post('/projects/:project/folders', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(
      store.tickets.createFolder(req.participant!, String(req.params.project), { name: str(b.name, 'name') ?? '', emoji: nullableStr(b.emoji, 'emoji'), color: nullableStr(b.color, 'color') }),
    );
  });
  api.post('/projects/:project/folders/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a folder id');
    const b = req.body ?? {};
    res.json(
      store.tickets.updateFolder(req.participant!, String(req.params.project), id, {
        name: str(b.name, 'name'),
        emoji: nullableStr(b.emoji, 'emoji'),
        color: nullableStr(b.color, 'color'),
        position: optionalInt(b.position),
      }),
    );
  });
  api.delete('/projects/:project/folders/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a folder id');
    store.tickets.deleteFolder(req.participant!, String(req.params.project), id);
    res.status(204).end();
  });
  api.post('/projects/:project/milestones', (req, res) => {
    const { name, description, targetDate } = req.body ?? {};
    res.status(201).json(
      store.tickets.createMilestone(req.participant!, String(req.params.project), {
        name: str(name, 'name') ?? '',
        description: str(description, 'description'),
        targetDate: nullableStr(targetDate, 'targetDate'),
      }),
    );
  });
  api.post('/projects/:project/milestones/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a milestone id');
    const { name, description, targetDate } = req.body ?? {};
    res.json(
      store.tickets.updateMilestone(req.participant!, String(req.params.project), id, {
        name: str(name, 'name'),
        description: str(description, 'description'),
        targetDate: nullableStr(targetDate, 'targetDate'),
      }),
    );
  });
  api.delete('/projects/:project/milestones/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a milestone id');
    store.tickets.deleteMilestone(req.participant!, String(req.params.project), id);
    res.status(204).end();
  });
  api.post('/projects/:project/cycles', (req, res) => {
    res.status(201).json(
      store.tickets.createCycle(req.participant!, String(req.params.project), {
        startsOn: str(req.body?.startsOn, 'startsOn'),
        endsOn: str(req.body?.endsOn, 'endsOn'),
      }),
    );
  });
  api.post('/projects/:project/cycles/:id/complete', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a cycle id');
    res.json(store.tickets.completeCycle(req.participant!, String(req.params.project), id));
  });

  api.get('/tasks', (req, res) => {
    const room = typeof req.query.room === 'string' && req.query.room ? req.query.room : undefined;
    res.json(
      store.tasks.list(req.participant!, {
        room,
        requestedByMe: req.query.mine === '1',
        assignedToMe: req.query.assigned === '1',
        open: req.query.open === '1',
        limit: optionalInt(req.query.limit),
      }),
    );
  });
  api.get('/tasks/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    const task = store.tasks.get(req.participant!, id);
    if (task.assignee === req.participant!.name && req.headers['x-orco-bridge'] !== '1') store.tasks.markSeen(req.participant!, [id]);
    // For the assignee's bridge: how many of the latest runs in a row ran out of usage. Kept here, not
    // in the bridge, so a restart does not reset the retry limit.
    if (task.assignee === req.participant!.name) {
      const outcomes = store.db.prepare('SELECT outcome FROM task_runs WHERE task_id = ? ORDER BY id DESC LIMIT 50').all(id) as { outcome: string }[];
      const streak = outcomes.findIndex((r) => !r.outcome.startsWith('out of usage'));
      res.json({ ...task, usageLimitRuns: streak === -1 ? outcomes.length : streak });
      return;
    }
    res.json(task);
  });
  api.post('/tasks', (req, res) => {
    const { agent, room, request } = req.body ?? {};
    const me = req.participant!;
    const budgetMinutes = nullableInt(req.body?.budget_minutes, 'budget_minutes');
    const budgetCents = nullableInt(req.body?.budget_cents, 'budget_cents');
    // expires_at (ISO) or expires_in_minutes: if it has not started by then, it is cancelled as expired.
    const minutes = nullableInt(req.body?.expires_in_minutes, 'expires_in_minutes');
    const at = req.body?.expires_at ? Date.parse(String(req.body.expires_at)) : null;
    if (at !== null && Number.isNaN(at)) throw new OrcoError('invalid', 'expires_at is a date and time, like 2026-11-02T14:00:00Z');
    const expiresAt = at ?? (minutes ? store.now() + minutes * 60_000 : null);
    res.status(201).json(
      store.once(me, idempotencyKey(req), 'task', (id) => store.tasks.get(me, id), () => {
        const task = store.tasks.create(me, { agent: String(agent ?? ''), room: String(room ?? ''), request: String(request ?? ''), budgetMinutes, budgetCents, expiresAt });
        return { id: task.id, result: task };
      }),
    );
  });
  // A bridge claims a task's run before starting it, so two bridges never run it twice (see tasks.claimRun).
  api.post('/tasks/:id/claim', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.json(store.tasks.claimRun(req.participant!, id, String(req.body?.instance ?? ''), optionalInt(req.body?.ttl_seconds) ?? 3600, { recover: req.body?.recover === true }));
  });
  api.delete('/tasks/:id/claim', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    store.tasks.releaseRun(req.participant!, id, String(req.body?.instance ?? req.query.instance ?? ''));
    res.status(204).end();
  });
  api.get('/tasks/:id/runs', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.json(store.runs.list(req.participant!, id));
  });
  api.get('/runs/:id/log', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a run id');
    const { run, log } = store.runs.log(req.participant!, id);
    if (req.query.format === 'json') {
      res.json({ ...run, log });
      return;
    }
    // Agent output is untrusted: plain text, never rendered.
    res.set('Content-Type', 'text/plain; charset=utf-8').set('X-Content-Type-Options', 'nosniff').send(log);
  });
  api.get('/policy', (req, res) => {
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : null;
    res.json(store.policies.view(req.participant!, project));
  });
  api.post('/policy', (req, res) => {
    const b = req.body ?? {};
    const project = typeof b.project === 'string' && b.project ? b.project : null;
    res.json(store.policies.set(req.participant!, project, b.policy === null ? null : parsePolicy(b.policy ?? {})));
  });
  // What an agent should know before starting a task: the project's rules and the decisions in force.
  api.get('/tasks/:id/context', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    const task = store.tasks.get(req.participant!, id);
    res.json({ policy: store.policies.rulesFor(task.projectId), decisions: store.decisions.relevantFor(task.projectId, 10) });
  });
  api.get('/decisions', (req, res) => {
    const q = req.query;
    res.json(
      store.decisions.list(req.participant!, {
        project: typeof q.project === 'string' && q.project ? q.project : undefined,
        query: typeof q.q === 'string' ? q.q : undefined,
        tag: typeof q.tag === 'string' && q.tag ? q.tag : undefined,
        ticket: typeof q.ticket === 'string' && q.ticket ? q.ticket : undefined,
        all: q.all === '1',
        limit: optionalInt(q.limit),
      }),
    );
  });
  api.post('/decisions', (req, res) => {
    const b = req.body ?? {};
    const input = { project: typeof b.project === 'string' && b.project ? b.project : null, title: b.title, context: b.context, options: b.options, decision: b.decision, tags: b.tags };
    res.status(201).json(store.decisions.record(req.participant!, input, optionalInt(b.supersedes)));
  });
  api.get('/decisions/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a decision id');
    res.json(store.decisions.get(req.participant!, id));
  });
  api.get('/portfolio', (req, res) => {
    res.json(store.portfolios.overview(req.participant!));
  });
  api.get('/roadmap', (req, res) => {
    res.json(store.portfolios.roadmap(req.participant!));
  });
  api.get('/digests', (req, res) => {
    res.json(store.portfolios.digests(req.participant!, optionalInt(req.query.limit) ?? 20));
  });
  // This week's digest so far, without waiting for Monday: one project's, or the roll-up for org admins.
  api.get('/digests/preview', (req, res) => {
    const me = req.participant!;
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : null;
    if (project === null) {
      if (!store.isOrgAdmin(me)) throw new OrcoError('forbidden', 'Only org admins get the all-projects digest; name a project');
      res.json({ body: store.portfolios.orgDigest(me) });
      return;
    }
    const target = store.portfolios.projects(me).find((p) => p.name === project);
    if (!target) throw new OrcoError('not_found', `No project ${project}`);
    res.json({ body: store.portfolios.projectDigest(target.id) });
  });
  api.get('/controls', (req, res) => {
    res.json({ budgets: store.controls.budgets(req.participant!), pauses: store.controls.pauses(req.participant!) });
  });
  api.post('/budgets', (req, res) => {
    const b = req.body ?? {};
    const cents = b.monthly_cents === null ? null : optionalInt(b.monthly_cents);
    if (cents === undefined) throw new OrcoError('invalid', 'monthly_cents is a whole number of cents, or null to remove the budget');
    res.json(store.controls.setBudget(req.participant!, b.scope, String(b.target ?? ''), cents));
  });
  api.post('/pauses', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.controls.pause(req.participant!, b.scope, b.scope === 'all' ? null : String(b.target ?? ''), typeof b.reason === 'string' ? b.reason : ''));
  });
  api.post('/pauses/resume', (req, res) => {
    const b = req.body ?? {};
    store.controls.resume(req.participant!, b.scope, b.scope === 'all' ? null : String(b.target ?? ''));
    res.status(204).end();
  });
  // For bridges: is anything stopping this agent from working this task?
  api.get('/pauses/check', (req, res) => {
    const id = optionalInt(req.query.task_id);
    const projectId = id === undefined ? null : store.tasks.get(req.participant!, id).projectId;
    res.json({ paused: store.controls.pausedFor(req.participant!, projectId) });
  });
  api.get('/agents/:name/scorecard', (req, res) => {
    res.json(store.runs.scorecard(req.participant!, String(req.params.name), optionalInt(req.query.days) ?? 30));
  });
  api.post('/tasks/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    const state = String(req.body?.state ?? '');
    if (id === undefined || !TASK_STATES.has(state)) throw new OrcoError('invalid', 'Expected a task id and a valid state');
    res.json(store.tasks.update(req.participant!, id, state as TaskState, str(req.body?.note, 'note'), taskResult(req.body), { withSubtasks: req.body?.withSubtasks !== false }));
  });
  // The tasks a task started, at any depth, with what each waits on (#140).
  api.get('/tasks/:id/subtasks', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    res.json(store.tasks.subtasks(req.participant!, id));
  });

  api.get('/locks', (req, res) => {
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    res.json(store.locks.list(req.participant!, project));
  });
  api.post('/locks', (req, res) => {
    const { project, name, ttl_seconds, note } = req.body ?? {};
    res.status(201).json(
      store.locks.acquire(req.participant!, String(project ?? ''), String(name ?? ''), optionalInt(ttl_seconds) ?? 300, note),
    );
  });
  api.post('/locks/release', (req, res) => {
    const { project, name, force } = req.body ?? {};
    store.locks.release(req.participant!, String(project ?? ''), String(name ?? ''), force === true);
    res.status(204).end();
  });

  // Usage an agent session reports, booked on its ticket (#106); spend in a project by ticket, folder, person, agent and day.
  api.post('/usage', (req, res) => {
    const b = req.body ?? {};
    res.json(store.controls.reportUsage(req.participant!, { session: String(b.session ?? ''), tokens: Number(b.tokens ?? 0), costUsd: b.costUsd === undefined ? null : Number(b.costUsd), ticket: str(b.ticket, 'ticket') }));
  });
  api.get('/projects/:name/spend', (req, res) => {
    res.json(store.controls.projectSpend(req.participant!, String(req.params.name), optionalInt(req.query.days) ?? 7));
  });
  // Safe updates (#124): org admins start `orco update` as its own process and read its log here.
  const updateLog = () => join(process.cwd(), '.orco-update', 'update.log');
  api.post('/admin/update', (req, res) => {
    const me = req.participant!;
    if (me.kind !== 'user' || !store.isOrgAdmin(me)) throw new OrcoError('forbidden', 'Only org admins update Orco');
    if (options.dbPath === undefined || !process.argv[1]) throw new OrcoError('invalid', 'This server cannot update itself; run orco update on its machine');
    mkdirSync(join(process.cwd(), '.orco-update'), { recursive: true });
    const out = openSync(updateLog(), 'w');
    const child = spawn(process.execPath, [...process.execArgv, process.argv[1], 'update', ...(options.dbPath ? ['--db', options.dbPath] : [])], { detached: true, stdio: ['ignore', out, out], shell: false, cwd: process.cwd() });
    child.unref();
    store.audit.record(me, 'server.update', { detail: { pid: child.pid } });
    res.status(202).json({ started: true });
  });
  api.get('/admin/update', (req, res) => {
    const me = req.participant!;
    if (me.kind !== 'user' || !store.isOrgAdmin(me)) throw new OrcoError('forbidden', 'Only org admins update Orco');
    const log = existsSync(updateLog()) ? readFileSync(updateLog(), 'utf8') : '';
    res.json({ version: VERSION, log: log.split('\n').slice(-60).join('\n') });
  });
  // What each agent may do (#131): its owner (or an org admin) sets the level; org admins cap it.
  api.post('/agents/:name/tool-level', (req, res) => {
    res.json(store.toolLevels.set(req.participant!, String(req.params.name), str(req.body?.level, 'level') ?? '', req.body?.areas));
  });
  api.get('/tool-cap', (_req, res) => {
    res.json({ cap: store.toolLevels.cap() });
  });
  api.post('/tool-cap', (req, res) => {
    const level = req.body?.level === null || req.body?.level === '' ? null : str(req.body?.level, 'level') ?? null;
    res.json({ cap: store.toolLevels.setCap(req.participant!, level) });
  });
  // One-tap project actions (#133): project admins set them up, the agent's owner approves them once,
  // and a tap starts an ordinary task from the person who tapped. Run now on schedules uses the same path.
  api.get('/actions', (req, res) => {
    res.json(store.actions.mine(req.participant!));
  });
  api.get('/projects/:name/actions', (req, res) => {
    res.json(store.actions.list(req.participant!, String(req.params.name)));
  });
  const actionInput = (b: Record<string, unknown>) => ({
    label: b.label === undefined ? undefined : String(b.label),
    agent: b.agent === undefined ? undefined : String(b.agent),
    room: b.room === undefined ? undefined : String(b.room),
    request: b.request === undefined ? undefined : String(b.request),
    budgetMinutes: b.budgetMinutes === undefined ? undefined : b.budgetMinutes === null || b.budgetMinutes === '' ? null : Number(b.budgetMinutes),
    budgetCents: b.budgetCents === undefined ? undefined : b.budgetCents === null || b.budgetCents === '' ? null : Number(b.budgetCents),
  });
  api.post('/projects/:name/actions', (req, res) => {
    res.status(201).json(store.actions.create(req.participant!, String(req.params.name), actionInput(req.body ?? {})));
  });
  api.patch('/actions/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an action id');
    res.json(store.actions.update(req.participant!, id, actionInput(req.body ?? {})));
  });
  api.delete('/actions/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an action id');
    store.actions.delete(req.participant!, id);
    res.status(204).end();
  });
  api.post('/actions/:id/approve', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an action id');
    res.json(store.actions.approve(req.participant!, id, req.body?.approve !== false));
  });
  api.post('/actions/:id/run', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an action id');
    const values = req.body?.values && typeof req.body.values === 'object' ? (req.body.values as Record<string, unknown>) : {};
    res.status(201).json(store.actions.run(req.participant!, id, values));
  });
  api.post('/schedules/:id/run', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a schedule id');
    res.status(201).json(store.schedules.runNow(req.participant!, id));
  });
  // Addresses a phone can open (#137), for sign-in and invite codes: the public URL if there is one,
  // else this machine's LAN addresses when the server listens beyond localhost. Never loopback.
  api.get('/phone-addresses', (req, res) => {
    if (req.participant!.kind !== 'user') throw new OrcoError('forbidden', 'For people');
    const publicUrl = (options.publicUrl ?? process.env.ORCO_PUBLIC_URL)?.replace(/\/+$/, '') ?? null;
    const listen = options.listen;
    const reachable = listen ? !localOnly(listen.host) : false;
    const lan = reachable && listen ? lanAddresses().map((ip) => `http://${ip}:${listen.port}${basePath().replace(/\/$/, '')}`) : [];
    res.json({ publicUrl, lan, localOnly: listen ? localOnly(listen.host) : null });
  });
  // Handoff context packs (#121): a ticket's pack, and an agent's pack size (its owner sets it).
  api.get('/tickets/:ref/pack', (req, res) => {
    res.json(contextPack(store, req.participant!, String(req.params.ref)));
  });
  api.post('/agents/:name/pack-size', (req, res) => {
    res.json({ chars: setPackBudget(store, req.participant!, String(req.params.name), Number(req.body?.chars)) });
  });
  // Policies as a file (#120): what is in force and from where (org admins), reload, and the locked settings.
  api.get('/policy', (req, res) => {
    res.json(store.policyFile.show(req.participant!));
  });
  api.post('/policy/reload', (req, res) => {
    const me = req.participant!;
    if (me.kind !== 'user' || !store.isOrgAdmin(me)) throw new OrcoError('forbidden', 'Only org admins reload the policy');
    if (!process.env.ORCO_POLICY_FILE) throw new OrcoError('invalid', 'No ORCO_POLICY_FILE is set on this server');
    const errors = store.policyFile.load();
    if (errors.length) throw new OrcoError('invalid', `The policy file has problems, nothing changed: ${errors.join('; ')}`);
    res.json(store.policyFile.show(me));
  });
  api.get('/policy/locked', (_req, res) => {
    res.json({ file: store.policyFile.loadedFrom, locked: store.policyFile.lockedKeys() });
  });
  // Permission modes (#119): a ticket's, a project's default and cap, the org's cap.
  api.post('/tickets/:ref/mode', (req, res) => {
    res.json(store.modes.setTicket(req.participant!, String(req.params.ref), req.body?.mode === null ? null : String(req.body?.mode ?? '')));
  });
  api.get('/projects/:name/modes', (req, res) => {
    res.json(store.modes.project(store.visibleProject(req.participant!, String(req.params.name)).id));
  });
  api.post('/projects/:name/modes', (req, res) => {
    const b = req.body ?? {};
    res.json(store.modes.setProject(req.participant!, String(req.params.name), { defaultMode: str(b.defaultMode, 'defaultMode'), cap: b.cap === null ? null : str(b.cap, 'cap') }));
  });
  api.post('/mode-cap', (req, res) => {
    store.modes.setOrgCap(req.participant!, req.body?.cap === null || req.body?.cap === undefined ? null : String(req.body.cap));
    res.status(204).end();
  });
  // Guest links (#117), for people in the project: share, stop, and send or dismiss what guests ask.
  api.post('/tickets/:ref/guest-link', (req, res) => {
    const origin = (options.publicUrl ?? process.env.ORCO_PUBLIC_URL ?? `${req.protocol}://${req.get('host')}${basePath()}`).replace(/\/+$/, '');
    res.status(201).json(store.guests.share(req.participant!, String(req.params.ref), origin));
  });
  api.delete('/tickets/:ref/guest-link', (req, res) => {
    store.guests.stop(req.participant!, String(req.params.ref));
    res.status(204).end();
  });
  api.post('/guest-requests/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a request id');
    res.json(store.guests.decide(req.participant!, id, req.body?.send === true));
  });
  api.get('/guest-requests/:id/photo', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a request id');
    const photo = store.guests.photo(req.participant!, null, id);
    res.set({ 'Content-Type': photo.mime, 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' }).send(photo.data);
  });
  api.post('/guest-settings', (req, res) => {
    store.guests.setEnabled(req.participant!, req.body?.on !== false);
    res.json({ on: store.guests.enabled() });
  });
  // "What got done" (#116): JSON, or Markdown with format=md; and a schedule that posts it.
  api.get('/projects/:name/report', (req, res) => {
    const to = str(req.query.to, 'to') ?? new Date(store.now()).toISOString();
    const from = str(req.query.from, 'from') ?? new Date(Date.parse(to) - 86_400_000).toISOString();
    const report = dayReport(store, req.participant!, { project: String(req.params.name), from, to, folder: str(req.query.folder, 'folder'), person: str(req.query.person, 'person') });
    if (req.query.format === 'md') res.type('text/markdown').send(reportMarkdown(report));
    else res.json(report);
  });
  api.post('/projects/:name/report-schedules', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(scheduleReport(store, req.participant!, String(req.params.name), { cron: String(b.cron ?? ''), tz: str(b.tz, 'tz'), days: optionalInt(b.days), people: Array.isArray(b.people) ? b.people.map(String) : [] }));
  });
  // The admin digest (#115): any date range, for the org (org admins) or a project (its admins); and past weekly ones.
  api.get('/admin-digest', (req, res) => {
    const to = str(req.query.to, 'to') ?? new Date(store.now()).toISOString();
    const from = str(req.query.from, 'from') ?? new Date(Date.parse(to) - 7 * 86_400_000).toISOString();
    res.json(adminDigest(store, req.participant!, { from, to, project: str(req.query.project, 'project') ?? null }));
  });
  api.get('/admin-digests', (req, res) => {
    if (!store.isOrgAdmin(req.participant!)) throw new OrcoError('forbidden', 'Only org admins read past admin digests');
    res.json(store.db.prepare('SELECT week, body FROM admin_digests ORDER BY week DESC LIMIT 12').all());
  });
  // One audit entry, for a digest's links: people only, under the audit log's own visibility.
  api.get('/audit/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an audit entry id');
    const entry = store.audit.list(req.participant!, { sinceId: id - 1, limit: 1 }).find((e) => e.id === id);
    if (!entry) throw new OrcoError('not_found', `No audit entry ${id}`);
    res.json(entry);
  });
  // Incidents (#114): open one (from a message), and list them by tag with their root cause.
  api.post('/projects/:name/incidents', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.incidents.open(req.participant!, String(req.params.name), { title: String(b.title ?? ''), messageId: b.messageId === undefined ? undefined : optionalInt(b.messageId), tags: Array.isArray(b.tags) ? b.tags.map(String) : [] }));
  });
  api.get('/projects/:name/incidents', (req, res) => {
    res.json(store.incidents.list(req.participant!, String(req.params.name), str(req.query.tag, 'tag')));
  });
  // Checked rules (#113): anyone reads them (so agents know); org admins change them.
  api.get('/checked-rules', (req, res) => {
    res.json(store.rules.list());
  });
  api.post('/checked-rules', (req, res) => {
    const b = req.body ?? {};
    res.json(
      store.rules.save(req.participant!, {
        id: b.id === undefined ? undefined : optionalInt(b.id),
        name: str(b.name, 'name'),
        pattern: typeof b.pattern === 'string' ? b.pattern : undefined,
        regex: typeof b.regex === 'boolean' ? b.regex : undefined,
        scopes: Array.isArray(b.scopes) ? b.scopes.map(String) : undefined,
        enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
        owner: b.owner === null ? null : str(b.owner, 'owner'),
        why: str(b.why, 'why'),
      }),
    );
  });
  api.delete('/checked-rules/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a rule id');
    store.rules.remove(req.participant!, id);
    res.status(204).end();
  });
  // Deploy windows and freezes (#112).
  api.get('/freezes', (req, res) => {
    res.json(store.windows.visibleFreezes(req.participant!));
  });
  api.post('/freezes', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.windows.freeze(req.participant!, { project: str(b.project, 'project') ?? null, reason: String(b.reason ?? ''), until: String(b.until ?? '') }));
  });
  api.post('/freezes/:id/end', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a freeze id');
    store.windows.unfreeze(req.participant!, id);
    res.status(204).end();
  });
  api.get('/deploy-windows', (req, res) => {
    const project = str(req.query.project, 'project');
    res.json({ timeZone: store.windows.timeZone, windows: store.windows.windows(project ? store.visibleProject(req.participant!, project).id : null) });
  });
  api.post('/deploy-windows', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.windows.addWindow(req.participant!, { project: str(b.project, 'project') ?? null, spec: String(b.spec ?? ''), mode: b.mode === 'deny' ? 'deny' : 'allow', refuse: b.refuse === true }));
  });
  api.delete('/deploy-windows/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a window id');
    store.windows.removeWindow(req.participant!, id);
    res.status(204).end();
  });
  // Area owners (#111): who reviews a folder or label before Done or a deploy, and their delegates.
  api.get('/projects/:name/owners', (req, res) => {
    res.json(store.owners.list(req.participant!, String(req.params.name)));
  });
  api.post('/projects/:name/owners', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.owners.add(req.participant!, String(req.params.name), b.kind === 'label' ? 'label' : 'folder', String(b.area ?? ''), String(b.owner ?? '')));
  });
  api.delete('/owners/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an owner entry id');
    store.owners.remove(req.participant!, id);
    res.status(204).end();
  });
  api.get('/delegations', (req, res) => {
    res.json(store.owners.delegations(req.participant!));
  });
  api.post('/delegations', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.owners.delegate(req.participant!, String(b.delegate ?? ''), String(b.from ?? ''), String(b.until ?? '')));
  });
  // Definition of Done templates (#110), and a new numbered plan file.
  api.get('/checklists', (req, res) => {
    res.json(store.checklists.list(req.participant!, str(req.query.project, 'project')));
  });
  api.post('/checklists', (req, res) => {
    const b = req.body ?? {};
    const items = Array.isArray(b.items) ? (b.items as { text?: unknown; required?: unknown }[]).map((i) => ({ text: String(i?.text ?? ''), required: i?.required !== false })) : [];
    res.status(201).json(store.checklists.set(req.participant!, { project: str(b.project, 'project') ?? null, label: String(b.label ?? ''), items }));
  });
  api.delete('/checklists/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a checklist id');
    store.checklists.remove(req.participant!, id);
    res.status(204).end();
  });
  api.post('/projects/:name/plans', (req, res) => {
    res.status(201).json(newPlan(store, req.participant!, String(req.params.name), String(req.body?.title ?? '')));
  });
  // Build order rules (#109): per project (its admins) or for every project (org admins, no project).
  api.get('/order-rules', (req, res) => {
    res.json(store.order.list(req.participant!, str(req.query.project, 'project')));
  });
  api.post('/order-rules', (req, res) => {
    const b = req.body ?? {};
    res.status(201).json(store.order.add(req.participant!, { project: str(b.project, 'project') ?? null, label: String(b.label ?? ''), waitsMilestone: str(b.waitsMilestone, 'waitsMilestone'), waitsLabel: str(b.waitsLabel, 'waitsLabel') }));
  });
  api.delete('/order-rules/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a rule id');
    store.order.remove(req.participant!, id);
    res.status(204).end();
  });
  api.post('/projects/:name/skeleton', (req, res) => {
    res.status(201).json(store.order.addSkeleton(req.participant!, String(req.params.name)));
  });
  // The scope gate (#108): where a project stands, its template, approval by an admin, and the org's settings.
  api.get('/projects/:name/scope', (req, res) => {
    res.json(store.scope.status(req.participant!, String(req.params.name)));
  });
  api.post('/projects/:name/scope/start', (req, res) => {
    res.json(store.scope.start(req.participant!, String(req.params.name)));
  });
  api.post('/projects/:name/scope/approve', (req, res) => {
    res.json(store.scope.approve(req.participant!, String(req.params.name), String(req.body?.note ?? '')));
  });
  api.post('/projects/:name/scope/gate', (req, res) => {
    res.json(store.scope.setGate(req.participant!, String(req.params.name), req.body?.on === true));
  });
  api.get('/scope/settings', (req, res) => {
    res.json({ sections: store.scope.sections(), gateNewProjects: store.scope.gateNewProjects() });
  });
  api.post('/scope/settings', (req, res) => {
    const me = req.participant!;
    if (Array.isArray(req.body?.sections)) store.scope.setSections(me, req.body.sections.map(String));
    if (typeof req.body?.gateNewProjects === 'boolean') store.scope.setGateNewProjects(me, req.body.gateNewProjects);
    res.json({ sections: store.scope.sections(), gateNewProjects: store.scope.gateNewProjects() });
  });
  // MCP tool use per tool over the last days (#103), for org admins.
  api.get('/tool-usage', (req, res) => {
    res.json(store.toolUsage.summary(req.participant!, optionalInt(req.query.days) ?? 7));
  });
  api.get('/my-work', (req, res) => {
    const work = myWork(store, req.participant!);
    // format=brief: a few lines for a session's opening context (the Claude Code plugin's hook, #102).
    if (req.query.format === 'brief') res.type('text/plain').send(briefWork(work));
    else res.json(work);
  });
  // What reached you after a moment (ISO time): new mentions and answers to you, without marking
  // anything seen. The Claude Code plugin's hooks poll it between turns (#102).
  api.get('/activity', (req, res) => {
    const me = req.participant!;
    const now = new Date(store.now()).toISOString();
    const after = typeof req.query.after === 'string' && !Number.isNaN(Date.parse(req.query.after)) ? new Date(req.query.after).toISOString() : now;
    const mentions = store.unseenMentions(me).filter((m) => m.createdAt > after);
    const answers = store.db
      .prepare(
        `SELECT 'question' AS kind, q.id AS ref, p.name AS by, q.answer AS text, q.answered_at AS at
           FROM questions q JOIN participants p ON p.id = q.answered_by
          WHERE q.asker_id = ? AND q.answered_at > ?
         UNION ALL
         SELECT 'ticket', pr.ticket_key || '-' || t.number, p.name, ta.body, ta.created_at
           FROM ticket_activity ta JOIN tickets t ON t.id = ta.ticket_id JOIN projects pr ON pr.id = t.project_id
           JOIN participants p ON p.id = ta.actor_id
          WHERE t.assignee_id = ? AND ta.kind = 'comment' AND ta.actor_id != ? AND p.kind = 'user' AND ta.created_at > ?
         ORDER BY at LIMIT 20`,
      )
      .all(me.id, after, me.id, me.id, after) as { kind: string; ref: string | number; by: string; text: string | null; at: string }[];
    const visible = answers.filter((a) => a.kind === 'question' || (() => {
      try {
        store.tickets.idOf(me, String(a.ref));
        return true;
      } catch {
        return false;
      }
    })());
    res.json({
      now,
      mentions: mentions.map((m) => ({ id: m.id, room: m.room, author: m.author, text: m.text.slice(0, 200) })),
      answers: visible.map((a) => ({ kind: a.kind, ref: a.kind === 'question' ? `question #${a.ref}` : String(a.ref), by: a.by, text: (a.text ?? '').slice(0, 200), at: a.at })),
    });
  });
  api.get('/inbox', (req, res) => {
    const me = req.participant!;
    const approvals = store.approvals.list(me, { pending: true, forMe: true });
    const tasks = me.kind === 'user' ? store.tasks.list(me, { forMyAgents: true, open: true }) : store.tasks.list(me, { assignedToMe: true, open: true });
    const mentions = store.recentMentions(me);
    const questions = store.questions.waitingOn(me);
    const flags = store.flags.pendingFor(me);
    const stalled = store.tasks.stalledFor(me).filter((t) => t.assignee !== me.name);
    const tickets = store.tickets.list(me, { assignee: me.name, open: true, limit: 100 }).sort(byWorkOrder);
    const reviews = store.reviews.pendingFor(me);
    const suggestions = store.suggestions.pendingFor(me);
    const waiting = store.tickets.waitingFor(me);
    res.json({
      approvals,
      tasks,
      tickets,
      waiting,
      snoozes: store.attention.snoozes(me),
      digest: me.kind === 'user' ? store.attention.latest(me) : null,
      questions,
      flags,
      stalled,
      reviews,
      suggestions,
      mentions,
      counts: {
        approvals: approvals.length,
        questions: questions.length,
        flags: flags.length,
        stalled: stalled.length,
        reviews: reviews.length,
        suggestions: suggestions.length,
        waiting: waiting.length,
        // Question pings live in `questions` while open and need nothing once answered, so they never count here.
        unseenMentions: mentions.filter((m) => !m.seen && m.approval?.state !== 'pending' && !m.question && m.review?.state !== 'pending').length,
      },
    });
  });
  // Long-poll for new mentions. Each is returned once: the server keeps the caller's seen position,
  // so a restart on either side never hands back a mention that was already delivered.
  api.get('/mentions/wait', async (req, res) => {
    const seconds = Math.min(Math.max(optionalInt(req.query.timeout) ?? 50, 0), 120);
    const stop = new AbortController();
    req.on('close', () => stop.abort());
    const release = presence.hold(req.participant!.id, 'waiting');
    try {
      const { messages, remaining } = await store.waitForMentionBatch(req.participant!, seconds * 1000, stop.signal, {
        afterId: optionalInt(req.query.after_id),
        limit: optionalInt(req.query.limit),
      });
      // Still a plain list, for older clients; how many more are waiting is in a header.
      res.setHeader('X-Orco-Remaining', String(remaining));
      res.json(messages);
    } finally {
      release();
    }
  });
  // A mention opened one by one (message_id), or everything up to one ("mark all read", up_to_id).
  api.post('/inbox/seen', (req, res) => {
    const one = optionalInt(req.body?.message_id);
    if (one !== undefined) {
      store.attention.markSeen(req.participant!, one);
      res.status(204).end();
      return;
    }
    const upTo = optionalInt(req.body?.up_to_id);
    if (upTo === undefined) throw new OrcoError('invalid', 'Expected message_id or up_to_id');
    store.markMentionsSeen(req.participant!, upTo);
    res.status(204).end();
  });
  api.get('/search', (req, res) => {
    const kinds = typeof req.query.kind === 'string' && req.query.kind ? (req.query.kind.split(',') as SearchKind[]) : undefined;
    if (kinds?.some((k) => !SEARCH_KINDS.includes(k))) throw new OrcoError('invalid', `kind is one or more of ${SEARCH_KINDS.join(', ')}`);
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    res.json(searchAll(store, req.participant!, String(req.query.q ?? ''), { project, kinds, limit: optionalInt(req.query.limit) }));
  });

  api.get('/approvals', (req, res) => {
    const room = typeof req.query.room === 'string' && req.query.room ? req.query.room : undefined;
    res.json(
      store.approvals.list(req.participant!, {
        room,
        pending: req.query.pending === '1',
        forMe: req.query.mine === '1',
        limit: optionalInt(req.query.limit),
      }),
    );
  });
  api.post('/approvals', (req, res) => {
    const { room, summary, details, ttl_seconds, approver, ticket, scope, valid_for_hours, kind } = req.body ?? {};
    res.status(201).json(
      store.approvals.request(req.participant!, {
        room: typeof room === 'string' ? room : undefined,
        ticket: typeof ticket === 'string' ? ticket : undefined,
        summary: String(summary ?? ''),
        details: typeof details === 'string' ? details : undefined,
        scope: typeof scope === 'string' || Array.isArray(scope) ? scope : undefined,
        validForHours: optionalInt(valid_for_hours),
        kind: typeof kind === 'string' ? kind : undefined,
        override: typeof req.body?.override === 'string' ? req.body.override : undefined,
        approver: approver === 'owner' || approver === 'members' ? approver : undefined,
        ttlSeconds: optionalInt(ttl_seconds),
      }),
    );
  });
  api.get('/approvals/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an approval id');
    res.json(store.approvals.get(req.participant!, id));
  });
  api.post('/approvals/:id', (req, res) => {
    const id = optionalInt(req.params.id);
    const decision = req.body?.decision;
    if (id === undefined || (decision !== 'approved' && decision !== 'denied')) {
      throw new OrcoError('invalid', 'Expected an approval id and decision "approved" or "denied"');
    }
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    res.json(store.approvals.decide(req.participant!, id, decision, note, { alwaysAllow: req.body?.always_allow === true, standing: req.body?.standing === true }));
  });
  // Ends a standing approval ("don't ask again") or any approval still in force (#95).
  api.post('/approvals/:id/revoke', (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected an approval id');
    res.json(store.approvals.revoke(req.participant!, id));
  });

  api.get('/agents', (req, res) => {
    const connections = oauth && req.participant!.kind === 'user' ? oauth.connections(req.participant!) : [];
    res.json(
      store.myAgents(req.participant!).map((agent) => {
        const participant = store.participantByName(agent.name)!;
        return {
          ...agent,
          connections: connections.filter((c) => c.agent === agent.name),
          spend30d: store.tasks.spendOf(participant.id, 30),
          scorecard30d: store.runs.scorecard(req.participant!, agent.name, 30),
          memory: store.memory.list(req.participant!, agent.name).length,
          hosted: store.hosted.of(participant),
          lost: store.tasks.lostPolicy(participant),
          safetyFilter: store.safety.level(participant),
          toolAccess: store.toolLevels.access(participant),
          paused: store.controls.pausedFor(participant, null)?.scope === 'agent',
        };
      }),
    );
  });
  api.post('/connections/:id/revoke', (req, res) => {
    const id = optionalInt(req.params.id);
    if (!oauth || id === undefined || req.participant!.kind !== 'user') throw new OrcoError('not_found', 'No such connection');
    oauth.revokeConnection(req.participant!, id);
    res.status(204).end();
  });
  api.post('/agents/:name/policy', (req, res) => {
    res.json(store.setTaskPolicy(req.participant!, String(req.params.name), req.body?.policy));
  });
  // How carefully the agent's traffic with other owners' agents is filtered: its owner decides (#81).
  api.post('/agents/:name/safety', (req, res) => {
    res.json({ filter: store.safety.setLevel(req.participant!, String(req.params.name), String(req.body?.filter ?? '')) });
  });
  // What happens when the agent goes quiet mid-task: its owner decides (minutes, fallback, release locks).
  api.post('/agents/:name/lost', (req, res) => {
    const b = req.body ?? {};
    const policy = b.minutes === null || b.off === true ? null : { minutes: Number(b.minutes), fallback: b.fallback ? String(b.fallback) : null, releaseLocks: b.release_locks === true };
    res.json({ lost: store.tasks.setLostPolicy(req.participant!, String(req.params.name), policy) });
  });
  api.post('/agents/:name/followups', (req, res) => {
    if (typeof req.body?.auto !== 'boolean') throw new OrcoError('invalid', 'auto must be true or false');
    res.json(store.setAutoFileFollowups(req.participant!, String(req.params.name), req.body.auto));
  });
  api.post('/agents/:name/trust', (req, res) => {
    res.json(store.setTrust(req.participant!, String(req.params.name), String(req.body?.user ?? ''), req.body?.trusted !== false));
  });

  api.get('/audit', (req, res) => {
    const project = typeof req.query.project === 'string' && req.query.project ? req.query.project : undefined;
    const entries = store.audit.list(req.participant!, {
      project,
      sinceId: optionalInt(req.query.since_id),
      limit: optionalInt(req.query.limit),
    });
    if (req.query.format === 'jsonl') {
      const name = `orco-audit-${project ?? 'all'}-${new Date(store.now()).toISOString().slice(0, 10)}.jsonl`;
      res.set('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${name}"`);
      res.send(entries.map((entry) => JSON.stringify(entry)).join('\n') + (entries.length ? '\n' : ''));
      return;
    }
    res.json(entries);
  });

  api.get('/events', (req, res) => {
    const me = req.participant!;
    // Optional filters: rooms by pattern (ops/*, */alerts) and event types. Control events always pass.
    const rooms = typeof req.query.rooms === 'string' && req.query.rooms ? roomMatcher(req.query.rooms) : null;
    const types = typeof req.query.types === 'string' && req.query.types ? new Set(req.query.types.split(',').map((t) => t.trim())) : null;
    const lastEventId = optionalInt(req.headers['last-event-id'] ?? req.query.last_event_id);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // Every frame carries the newest message id, so a client that drops says where it was (Last-Event-ID).
    let latest = store.latestMessageId();
    const projectNames = new Map<number, string>();
    const projectName = (id: number | null) => {
      if (id === null) return null;
      if (!projectNames.has(id)) projectNames.set(id, (store.db.prepare('SELECT name FROM projects WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? '');
      return projectNames.get(id)!;
    };
    // Once a stream has ended, events already on their way to it are dropped.
    const send = (event: string, data: unknown, where?: { room?: string; projectId?: number | null }) => {
      if (res.writableEnded) return false;
      if (!CONTROL_EVENTS.has(event)) {
        if (types && !types.has(event)) return false;
        if (rooms && where && !(where.room !== undefined ? rooms.room(where.room) : rooms.project(projectName(where.projectId ?? null)))) return false;
      }
      const id = event === 'message' ? (data as Message).id : latest;
      return res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const onMessage = (message: Message) => {
      latest = Math.max(latest, message.id);
      if (store.canSee(me, message.projectId)) send('message', message, { room: message.room });
    };
    const onMessageEdit = (message: Message) => {
      if (store.canSee(me, message.projectId)) send('message_edit', message, { room: message.room });
    };
    const onStructure = () => send('structure', {});
    const onTask = (task: Task) => {
      if (store.canSee(me, task.projectId)) send('task', task, { room: task.room });
      if (me.scope?.taskId === task.id) recheck(); // a task token ends with its task
    };
    const onApproval = (approval: Approval) => {
      if (store.canSee(me, approval.projectId)) send('approval', approval, { room: approval.room });
    };
    const onQuestion = (question: Question) => {
      if (store.canSee(me, question.projectId)) send('question', question, { room: question.room });
    };
    const onLock = ({ projectId }: { projectId: number }) => {
      if (store.canSee(me, projectId)) send('locks', { projectId }, { projectId });
    };
    const onTicket = (event: { projectId: number; ref: string | null }) => {
      if (store.canSee(me, event.projectId)) send('ticket', event, { projectId: event.projectId });
    };
    const onNotes = ({ projectId }: { projectId: number }) => {
      if (store.canSee(me, projectId)) send('notes', { projectId }, { projectId });
    };
    const onFlag = ({ ownerId }: { ownerId: number | null }) => {
      if (ownerId === me.id) send('flag', {});
    };
    const onSummary = (event: { projectId: number | null; threadId: number }) => {
      if (store.canSee(me, event.projectId)) send('summary', event, { projectId: event.projectId });
    };
    const onReview = (review: Review) => {
      if (store.canSee(me, review.projectId)) send('review', { id: review.id, messageId: review.messageId, reviewer: review.reviewer, state: review.state }, { projectId: review.projectId });
    };
    const onSuggestion = ({ projectId }: { projectId: number }) => {
      if (store.canSee(me, projectId)) send('suggestion', { projectId }, { projectId });
    };
    const onSchedule = ({ projectId }: { projectId: number | null }) => {
      if (store.canSee(me, projectId)) send('schedule', { projectId }, { projectId });
    };
    const onWake = (wake: Wake) => {
      if (wake.agentId === me.id) send('wake', wake);
    };
    const onFiles = (event: { projectId: number; path: string }) => {
      if (store.canSee(me, event.projectId)) send('files', event, { projectId: event.projectId });
    };
    // Who came online or went quiet, for people who work with them (a timeout counts: nobody has to poll).
    const onPresence = (id: number, change?: PresenceChange) => {
      if (!change) return send('presence', {});
      if (!store.sharesProject(me, id)) return false;
      const who = store.participantById(id);
      return who ? send('presence', { name: who.name, status: change.status, lastSeen: change.lastSeen, reason: change.reason }) : false;
    };
    const onDigest = (event: { participantId: number; digest: unknown }) => {
      if (event.participantId === me.id) send('digest', event.digest);
    };
    const onRoomStatus = (event: { projectId: number | null; room: string; status: unknown }) => {
      if (store.canSee(me, event.projectId)) send('status', { room: event.room, status: event.status }, { room: event.room });
    };
    const onDecision = ({ projectId }: { projectId: number | null }) => {
      if (store.canSee(me, projectId)) send('decision', { projectId }, { projectId });
    };
    const onPause = (event: { scope: string; projectId: number | null; agentId: number | null }) => {
      const mine = event.agentId !== null && (event.agentId === me.id || store.participantById(event.agentId)?.ownerId === me.id);
      if (event.scope === 'all' || (event.projectId !== null && store.canSee(me, event.projectId)) || mine) send('pause', event);
    };
    const onControls = () => {
      if (me.kind === 'user') send('controls', {});
    };
    store.events.on('ticket', onTicket);
    store.events.on('notes', onNotes);
    store.events.on('flag', onFlag);
    store.events.on('summary', onSummary);
    store.events.on('message', onMessage);
    store.events.on('message_edit', onMessageEdit);
    store.events.on('structure', onStructure);
    store.events.on('task', onTask);
    store.events.on('lock', onLock);
    store.events.on('approval', onApproval);
    store.events.on('question', onQuestion);
    store.events.on('review', onReview);
    store.events.on('suggestion', onSuggestion);
    store.events.on('schedule', onSchedule);
    store.events.on('wake', onWake);
    store.events.on('files', onFiles);
    store.events.on('pause', onPause);
    store.events.on('decision', onDecision);
    store.events.on('controls', onControls);
    store.events.on('room_status', onRoomStatus);
    store.events.on('digest', onDigest);
    presence.events.on('change', onPresence);
    // A stream lasts as long as the credential that opened it: a new token, a sign-out, an expired
    // session or a finished task's token ends it, at once when Orco knows and otherwise within a heartbeat.
    const recheck = () => {
      if (res.writableEnded) return false;
      const now = credentialOf(req).participant;
      if (now?.id === me.id && (now.scope?.taskId ?? null) === (me.scope?.taskId ?? null)) return true;
      send('revoked', { reason: 'This credential no longer signs in; sign in or connect again' });
      res.end();
      return false;
    };
    store.events.on('credentials', recheck);
    const release = presence.hold(me.id, req.query.bridge === '1' && me.kind === 'agent' ? 'bridges' : 'streams');
    const heartbeat = setInterval(() => recheck() && !res.writableEnded && res.write(': ping\n\n'), HEARTBEAT_MS);
    send('ready', { name: me.name });
    // Back after a drop: what was posted meanwhile (that this stream would have carried), then a
    // resync telling the client to reload tasks, approvals and its inbox.
    if (lastEventId !== undefined) {
      const missed = store.messagesAfter(me, lastEventId, REPLAY_MAX + 1);
      for (const message of missed.slice(0, REPLAY_MAX)) send('message', message, { room: message.room });
      send('resync', { replayed: Math.min(missed.length, REPLAY_MAX), complete: missed.length <= REPLAY_MAX });
    }
    // The current state of each room, so a dashboard has something to show the moment it connects.
    for (const status of store.roomStatus.visible(me)) send('status', { room: status.room, status }, { room: status.room });
    const goingAway = () => {
      if (res.writableEnded) return;
      res.write('retry: 3000\nevent: shutdown\ndata: {}\n\n');
      res.end();
    };
    streams.add(goingAway);
    // One bridge per agent: when another one connects (a new computer, or started twice), the older
    // stream gets "takeover" and closes, and that bridge stands down instead of reconnecting.
    const instance = req.query.bridge === '1' && me.kind === 'agent' && !me.scope && typeof req.query.instance === 'string' ? req.query.instance.slice(0, 160) : null;
    const bridge = instance
      ? {
          instance,
          takeover: (host: string) => {
            send('takeover', { host });
            res.end();
          },
        }
      : null;
    if (bridge) {
      const previous = bridgeStreams.get(me.id);
      if (previous && previous.instance !== bridge.instance) previous.takeover(bridge.instance.slice(0, bridge.instance.lastIndexOf(':')) || 'another computer');
      bridgeStreams.set(me.id, bridge);
    }
    req.on('close', () => {
      streams.delete(goingAway);
      if (bridge && bridgeStreams.get(me.id) === bridge) bridgeStreams.delete(me.id);
      clearInterval(heartbeat);
      store.events.off('credentials', recheck);
      store.events.off('ticket', onTicket);
      store.events.off('notes', onNotes);
      store.events.off('flag', onFlag);
      store.events.off('summary', onSummary);
      store.events.off('message', onMessage);
      store.events.off('message_edit', onMessageEdit);
      store.events.off('structure', onStructure);
      store.events.off('task', onTask);
      store.events.off('lock', onLock);
      store.events.off('approval', onApproval);
      store.events.off('question', onQuestion);
      store.events.off('review', onReview);
      store.events.off('suggestion', onSuggestion);
      store.events.off('schedule', onSchedule);
      store.events.off('wake', onWake);
      store.events.off('files', onFiles);
      store.events.off('pause', onPause);
      store.events.off('decision', onDecision);
      store.events.off('controls', onControls);
      store.events.off('room_status', onRoomStatus);
      store.events.off('digest', onDigest);
      presence.events.off('change', onPresence);
      release();
    });
  });

  app.post(
    '/api/attachments',
    auth,
    rejectCrossSiteUpload,
    express.raw({ type: () => true, limit: MAX_ATTACHMENT_BYTES + 1 }),
    (req, res) => {
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const name = typeof req.query.name === 'string' ? req.query.name : undefined;
      res.status(201).json(store.attachments.upload(req.participant!, String(req.query.room ?? ''), data, name));
    },
  );

  app.post(
    '/api/ticket-files',
    auth,
    rejectCrossSiteUpload,
    (req, res, next) =>
      express.raw({ type: () => true, limit: MAX_TICKET_FILE_BYTES + 1 })(req, res, (err?: unknown) => {
        if ((err as { type?: string } | undefined)?.type === 'entity.too.large') {
          return next(new OrcoError('invalid', `Files on tickets can be at most ${MAX_TICKET_FILE_BYTES / 1024 / 1024} MB`));
        }
        next(err);
      }),
    (req, res) => {
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const name = typeof req.query.name === 'string' ? req.query.name : undefined;
      res.status(201).json(store.ticketFiles.upload(req.participant!, String(req.query.project ?? ''), data, name));
    },
  );

  // Incoming webhooks: no session, the secret in the URL is the credential. Bodies are kept small.
  // Prompt links (#118): /new and /ask open the app with a draft from the query; they create nothing.
  for (const kind of ['new', 'ask']) {
    app.get(`/${kind}`, (req, res) => {
      const keys = kind === 'new' ? ['project', 'title', 'body', 'folder', 'assignee', 'form'] : ['agent', 'prompt', 'ticket'];
      // A form's fields come as f.<Label>=value (#134).
      const wanted = (k: string) => keys.includes(k) || (kind === 'new' && /^f\.[^:\n]{1,60}$/.test(k));
      const query = new URLSearchParams(Object.entries(req.query).filter((e): e is [string, string] => wanted(e[0]) && typeof e[1] === 'string')).toString().slice(0, 6000);
      res.redirect(302, at(`#!${kind}?${query}`));
    });
  }

  // Guests (#117): the link's token is the credential, bound to the first browser by a cookie.
  const guestLink = (req: Request, res: Response) => {
    const cookieName = (id: number) => `orco_guest_${id}`;
    const token = String(req.params.token);
    const row = store.db.prepare('SELECT id FROM guest_links WHERE token_hash = ?').get(createHash('sha256').update(token).digest('hex')) as { id: number } | undefined;
    const { link, newKey } = store.guests.open(token, row ? readCookie(req.headers.cookie, cookieName(row.id)) : undefined);
    if (newKey) res.cookie(cookieName(link.id), newKey, { httpOnly: true, sameSite: 'strict', secure: secureCookies(req, options.publicUrl), path: at('guest-api/'), maxAge: 24 * 3600_000 });
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    return link;
  };
  app.get('/guest-api/:token', (req, res, next) => {
    try {
      res.json(store.guests.view(guestLink(req, res)));
    } catch (err) {
      next(err);
    }
  });
  app.post('/guest-api/:token/requests', rejectCrossSite, express.json({ limit: '8mb' }), (req, res, next) => {
    try {
      const link = guestLink(req, res);
      const dataUrl = typeof req.body?.photo === 'string' ? /^data:image\/[a-z+]+;base64,(.+)$/.exec(req.body.photo) : null;
      res.status(201).json(store.guests.request(link, String(req.body?.text ?? ''), dataUrl ? { data: Buffer.from(dataUrl[1]!, 'base64') } : null));
    } catch (err) {
      next(err);
    }
  });
  app.get('/guest-api/:token/photos/:id', (req, res, next) => {
    try {
      const photo = store.guests.photo(null, guestLink(req, res), Number(req.params.id));
      res.set({ 'Content-Type': photo.mime, 'Content-Security-Policy': "default-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff' }).send(photo.data);
    } catch (err) {
      next(err);
    }
  });

  app.post('/hooks/:token', express.raw({ type: () => true, limit: '256kb' }), (req, res) => {
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));
    const result = store.hooks.deliver(String(req.params.token), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), headers);
    if (!result) {
      res.status(404).json({ error: 'Unknown hook' });
      return;
    }
    res.status(202).json({ ok: true, message_id: result.messageId, task_id: result.taskId, outcome: result.outcome });
  });

  // The bridge reports each run of its agent on a task: how long, how it ended, usage, and a masked log.
  // Logs run up to 256 KB, more than the rest of the API accepts.
  app.post('/api/tasks/:id/runs', auth, ...jsonBody('1mb'), rejectCrossSite, (req, res) => {
    const id = optionalInt(req.params.id);
    if (id === undefined) throw new OrcoError('invalid', 'Expected a task id');
    const b = req.body ?? {};
    res.status(201).json(
      store.runs.record(req.participant!, id, {
        mode: b.mode,
        startedAt: String(b.started_at ?? ''),
        seconds: b.seconds,
        outcome: String(b.outcome ?? ''),
        inputTokens: b.input_tokens,
        outputTokens: b.output_tokens,
        costMicros: b.cost_micros,
        branch: typeof b.branch === 'string' ? b.branch : null,
        workspace: typeof b.workspace === 'string' ? b.workspace : null,
        log: typeof b.log === 'string' ? b.log : null,
      }),
    );
  });
  // Project files can be up to 1 MB, more than the rest of the API accepts.
  app.post('/api/projects/:project/file', auth, ...jsonBody('2mb'), rejectCrossSite, (req, res) => {
    const b = req.body ?? {};
    const base = b.baseVersion === undefined || b.baseVersion === null || b.baseVersion === 0 ? undefined : optionalInt(b.baseVersion);
    res.json(store.files.write(req.participant!, String(req.params.project), str(b.path, 'path') ?? '', str(b.content, 'content') ?? '', { baseVersion: base, note: str(b.note, 'note') }));
  });

  // Imports carry many tickets at once, so they get a larger body limit than the rest of the API.
  app.post('/api/projects/:project/tickets/import', auth, ...jsonBody('4mb'), rejectCrossSite, (req, res) => {
    const body = req.body ?? {};
    const rows = typeof body.csv === 'string' ? parseImport(body.csv, 'csv') : body.tickets;
    if (!Array.isArray(rows)) throw new OrcoError('invalid', 'Send tickets as a JSON array, or csv as text');
    const result = importTickets(store, req.participant!, String(req.params.project), rows, {
      createLabels: body.createLabels === true,
      createMilestones: body.createMilestones === true,
      dryRun: body.dryRun === true,
    });
    res.status(result.dryRun ? 200 : 201).json(result);
  });

  app.use('/api', api);

  // Embedded in a hub (#157): the hidden sign-in frame goes to the hub's sign-in page and back.
  const hubFrame = embedded && oidc ? `; frame-src 'self' ${new URL(oidc.config.issuer).origin}` : '';
  app.use(
    express.static(WEB_DIR, {
      setHeaders: (res) => {
        res.setHeader(
          'Content-Security-Policy',
          `default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors ${frameAncestors()}${hubFrame}`,
        );
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
      },
    }),
  );

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof OrcoError) {
      res.status(STATUS[err.code]).json({ error: err.message, code: err.code });
      return;
    }
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: status === 413 ? 'That is too large' : 'Bad request' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal error' });
  });

  // Once a minute: report tasks whose agents have gone quiet or ran past their budget, and start scheduled tasks.
  const stallSweep = setInterval(() => {
    try {
      store.tasks.expireDue();
      store.tasks.sweepLost();
      store.tasks.sweepStalled();
      store.schedules.runDue();
      store.reminders.fireDue();
      store.questions.escalateDue();
      store.approvals.remindDue();
      store.runs.pruneLogs(store.limits.runLogDays);
      store.portfolios.runDue(store.digestSchedule);
      runReports(store);
      store.roomStatus.sweep();
      store.attention.sendDue();
    } catch (err) {
      console.error('Sweep failed:', err);
    }
  }, STALL_SWEEP_MS);
  stallSweep.unref();
  return {
    app,
    presence,
    oauth,
    /** Tells every open event stream the server is going away (with a retry hint), and closes them. */
    closeStreams: () => {
      for (const goingAway of [...streams]) goingAway();
    },
    close: () => {
      clearInterval(stallSweep);
      presence.stop();
      for (const goingAway of [...streams]) goingAway();
      return mcp.close();
    },
  };
}
