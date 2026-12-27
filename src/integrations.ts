import { randomBytes } from 'node:crypto';
import { OrcoError } from './errors.js';
import { normalizeIdentity } from './identities.js';
import type { Participant, Store } from './store.js';
import { hashToken } from './tokens.js';

/*
 * Integration tokens (#159, #152): for a company system or chat assistant that is not an agent in
 * the chat. An org admin makes one with the scopes it needs; the token is printed once and stored as
 * a SHA-256 hash, like every Orco token.
 *
 *   people:read  look up a member by the email they sign in with (GET /api/integration/people).
 *   act_as       act for a member who asked it to (X-Orco-Act-As: <email or name>): the request runs
 *                as that member, with their permissions, and is recorded as "<member> via <integration>".
 *   intake       raise tickets from its own records into a project's review queue (#156).
 *
 * An integration token reaches only the integration routes and, acting for a member, ticket and
 * message work; never consent settings, approvals, the audit log or anything an admin does.
 */
export const INTEGRATION_SCOPES = ['people:read', 'act_as', 'intake'] as const;
export type IntegrationScope = (typeof INTEGRATION_SCOPES)[number];

export interface Integration {
  id: number;
  name: string;
  scopes: IntegrationScope[];
  createdBy: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

const PREFIX = 'orco_i_';
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

export function isIntegrationToken(token: string): boolean {
  return token.startsWith(PREFIX);
}

interface Row {
  id: number;
  name: string;
  scopes: string;
  created_by: string | null;
  created_at: string;
  last_used_at: string | null;
}

export class Integrations {
  constructor(private readonly store: Store) {}

  private toIntegration(r: Row): Integration {
    return { id: r.id, name: r.name, scopes: JSON.parse(r.scopes) as IntegrationScope[], createdBy: r.created_by, createdAt: r.created_at, lastUsedAt: r.last_used_at };
  }

  private admin(actor: Participant | null): void {
    // null is the server's operator, on the command line.
    if (actor && (actor.kind !== 'user' || actor.scope || actor.via || !this.store.isOrgAdmin(actor))) throw new OrcoError('forbidden', 'Only org admins manage integrations');
  }

  list(actor: Participant | null): Integration[] {
    this.admin(actor);
    return (
      this.store.db
        .prepare('SELECT i.id, i.name, i.scopes, p.name AS created_by, i.created_at, i.last_used_at FROM integrations i LEFT JOIN participants p ON p.id = i.created_by WHERE i.revoked_at IS NULL ORDER BY i.name')
        .all() as unknown as Row[]
    ).map((r) => this.toIntegration(r));
  }

  /** Makes an integration and returns its token, shown once. */
  create(actor: Participant | null, name: string, scopes: unknown): { integration: Integration; token: string } {
    this.admin(actor);
    const n = String(name ?? '').trim().toLowerCase();
    if (!NAME.test(n)) throw new OrcoError('invalid', 'Name an integration with lower-case letters, digits and dashes, like chat-assistant');
    const list = [...new Set(Array.isArray(scopes) ? scopes.map(String) : String(scopes ?? '').split(',').map((s) => s.trim()).filter(Boolean))];
    if (!list.length) throw new OrcoError('invalid', `Give it at least one scope: ${INTEGRATION_SCOPES.join(', ')}`);
    const bad = list.filter((s) => !INTEGRATION_SCOPES.includes(s as IntegrationScope));
    if (bad.length) throw new OrcoError('invalid', `Unknown scope ${bad.join(', ')}; scopes are ${INTEGRATION_SCOPES.join(', ')}`);
    if (this.store.db.prepare('SELECT 1 FROM integrations WHERE name = ? AND revoked_at IS NULL').get(n)) throw new OrcoError('conflict', `There is already an integration named ${n}`);
    const token = `${PREFIX}${randomBytes(32).toString('base64url')}`;
    const { lastInsertRowid } = this.store.db
      .prepare('INSERT INTO integrations (name, token_hash, scopes, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(n, hashToken(token), JSON.stringify(list), actor?.id ?? null, new Date(this.store.now()).toISOString());
    this.store.audit.record(actor, 'integration.create', { subject: `integration:${n}`, detail: { scopes: list } });
    const row = this.store.db.prepare('SELECT i.id, i.name, i.scopes, p.name AS created_by, i.created_at, i.last_used_at FROM integrations i LEFT JOIN participants p ON p.id = i.created_by WHERE i.id = ?').get(Number(lastInsertRowid)) as unknown as Row;
    return { integration: this.toIntegration(row), token };
  }

  revoke(actor: Participant | null, name: string): void {
    this.admin(actor);
    const changed = Number(this.store.db.prepare(`UPDATE integrations SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL`).run(new Date(this.store.now()).toISOString(), String(name)).changes);
    if (!changed) throw new OrcoError('not_found', `No integration named ${name}`);
    this.store.audit.record(actor, 'integration.revoke', { subject: `integration:${name}` });
  }

  authenticate(token: string): Integration | null {
    if (!isIntegrationToken(token)) return null;
    const row = this.store.db
      .prepare('SELECT i.id, i.name, i.scopes, p.name AS created_by, i.created_at, i.last_used_at FROM integrations i LEFT JOIN participants p ON p.id = i.created_by WHERE i.token_hash = ? AND i.revoked_at IS NULL')
      .get(hashToken(token)) as unknown as Row | undefined;
    if (!row) return null;
    this.store.db.prepare('UPDATE integrations SET last_used_at = ? WHERE id = ?').run(new Date(this.store.now()).toISOString(), row.id);
    return this.toIntegration(row);
  }

  need(integration: Integration, scope: IntegrationScope): void {
    if (!integration.scopes.includes(scope)) throw new OrcoError('forbidden', `The ${integration.name} integration does not have the ${scope} scope; an org admin can make it a token that does`);
  }

  /** A member by the email they sign in with: exact, case-blind. */
  personByEmail(integration: Integration, email: string): { id: number; name: string } {
    this.need(integration, 'people:read');
    const key = normalizeIdentity(email);
    const person = key ? this.store.identities.userFor(key) : null;
    if (!person) throw new OrcoError('not_found', 'Nobody signs in with that email');
    return { id: person.id, name: person.name };
  }

  /** The member an act_as request runs as, by email or name. They act with their own permissions. */
  member(integration: Integration, who: string): Participant {
    this.need(integration, 'act_as');
    const key = who.includes('@') ? normalizeIdentity(who) : null;
    const person = key ? this.store.identities.userFor(key) : this.store.participantByName(who.trim().toLowerCase());
    if (!person || person.kind !== 'user' || this.store.isSystem(person)) throw new OrcoError('not_found', `No member ${who}`);
    return { ...person, via: integration.name };
  }
}

/**
 * What an integration acting for a member may reach (#152), by full path: reading (but not the audit
 * log, admin routes, integrations or secrets) and ticket and message work. Consent settings, approval
 * decisions, ticket modes, guest links, tokens and everything an admin does stay with the person.
 */
export function actingForAllows(method: string, fullPath: string): boolean {
  const p = fullPath.replace(/\/+$/, '');
  if (!p.startsWith('/api/')) return false;
  if (/^\/api\/(audit|admin|integrations|secrets|me\/token|users\/[^/]+\/token)(\/|$)/.test(p)) return false;
  if (method === 'GET' || method === 'HEAD') return true;
  return [
    /^\/api\/projects\/[^/]+\/tickets$/,
    /^\/api\/tickets\/[^/]+$/,
    /^\/api\/tickets\/[^/]+\/(comments|waiting|claim)$/,
    /^\/api\/messages$/,
    /^\/api\/messages\/\d+\/edit$/,
  ].some((r) => r.test(p));
}
