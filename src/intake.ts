import { OrcoError } from './errors.js';
import type { Integration } from './integrations.js';
import type { Participant, Store } from './store.js';

/*
 * Inbound tickets from another system (#156), with a review queue. A company system (a
 * customer-request inbox, say) holding an integration token with the intake scope sends a request
 * with its own reference and a link back to its record. Nothing reaches a project board until a
 * person accepts it there (optionally assigning it); they may dismiss it instead. The same reference
 * sent again updates the waiting request, or the ticket it became.
 */
export interface IntakeItem {
  id: number;
  source: string;
  project: string;
  externalRef: string;
  title: string;
  description: string;
  url: string | null;
  state: 'pending' | 'accepted' | 'dismissed';
  ticket: string | null;
  createdAt: string;
  updatedAt: string;
  decidedBy: string | null;
}

interface Row {
  id: number;
  source: string;
  project: string;
  project_id: number;
  external_ref: string;
  title: string;
  description: string;
  url: string | null;
  state: IntakeItem['state'];
  ticket_key: string | null;
  ticket_number: number | null;
  created_at: string;
  updated_at: string;
  decided_by: string | null;
}

const SELECT = `
  SELECT i.id, g.name AS source, p.name AS project, i.project_id, i.external_ref, i.title, i.description, i.url, i.state,
         p.ticket_key, t.number AS ticket_number, i.created_at, i.updated_at, d.name AS decided_by
  FROM intake_items i JOIN integrations g ON g.id = i.integration_id JOIN projects p ON p.id = i.project_id
  LEFT JOIN tickets t ON t.id = i.ticket_id LEFT JOIN participants d ON d.id = i.decided_by
`;

const line = (v: unknown, max: number, what: string) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!s) throw new OrcoError('invalid', `${what} is required`);
  if (s.length > max) throw new OrcoError('invalid', `${what} can be at most ${max} characters`);
  return s;
};

export class Intake {
  constructor(private readonly store: Store) {}

  private toItem(r: Row): IntakeItem {
    return {
      id: r.id,
      source: r.source,
      project: r.project,
      externalRef: r.external_ref,
      title: r.title,
      description: r.description,
      url: r.url,
      state: r.state,
      ticket: r.ticket_number === null ? null : `${r.ticket_key}-${r.ticket_number}`,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      decidedBy: r.decided_by,
    };
  }

  private row(id: number): Row | undefined {
    return this.store.db.prepare(`${SELECT} WHERE i.id = ?`).get(id) as unknown as Row | undefined;
  }

  /** A request from the other system: a new one waits for review; a known reference updates what it became. */
  receive(integration: Integration, input: { project?: unknown; externalRef?: unknown; title?: unknown; description?: unknown; url?: unknown }): IntakeItem & { created: boolean } {
    this.store.integrations.need(integration, 'intake');
    const project = this.store.db.prepare('SELECT id, name FROM projects WHERE name = ?').get(String(input.project ?? '')) as { id: number; name: string } | undefined;
    if (!project) throw new OrcoError('not_found', `No project ${String(input.project ?? '')}`);
    const externalRef = line(input.externalRef, 200, 'external_ref');
    const title = line(input.title, 200, 'title');
    const description = String(input.description ?? '').trim().slice(0, 20_000);
    const url = input.url ? String(input.url).trim() : null;
    if (url && !/^https?:\/\/\S+$/.test(url)) throw new OrcoError('invalid', 'url is an http(s) link to the record in your system');
    const now = new Date(this.store.now()).toISOString();
    const existing = this.store.db.prepare('SELECT id, ticket_id, state FROM intake_items WHERE integration_id = ? AND external_ref = ?').get(integration.id, externalRef) as
      | { id: number; ticket_id: number | null; state: string }
      | undefined;
    if (existing) {
      this.store.db.prepare('UPDATE intake_items SET title = ?, description = ?, url = ?, updated_at = ? WHERE id = ?').run(title, description, url, now, existing.id);
      if (existing.ticket_id !== null) {
        // The ticket it became follows its source; Orco-side work on it stays.
        this.store.tickets.fromSource(existing.ticket_id, integration.name, { title, description: sourced(description, integration.name, externalRef, url), url });
      }
      return { ...this.toItem(this.row(existing.id)!), created: false };
    }
    const { lastInsertRowid } = this.store.db
      .prepare("INSERT INTO intake_items (integration_id, project_id, external_ref, title, description, url, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)")
      .run(integration.id, project.id, externalRef, title, description, url, now, now);
    this.store.audit.record(null, 'intake.receive', { projectId: project.id, subject: `intake:${lastInsertRowid}`, detail: { source: integration.name, externalRef } });
    this.store.events.emit('ticket', { projectId: project.id, ref: null });
    return { ...this.toItem(this.row(Number(lastInsertRowid))!), created: true };
  }

  private reviewer(actor: Participant, projectId: number): void {
    if (actor.kind !== 'user' || actor.scope) throw new OrcoError('forbidden', 'A person reviews inbound requests');
    if (!this.store.canSee(actor, projectId)) throw new OrcoError('not_found', 'No such request');
    this.store.assertWrite(actor, projectId);
  }

  /** Requests waiting for review in a project (or every project the person can see). */
  pending(actor: Participant, project?: string): IntakeItem[] {
    const p = project ? this.store.visibleProject(actor, project) : null;
    const rows = this.store.db.prepare(`${SELECT} WHERE i.state = 'pending' ${p ? 'AND i.project_id = ?' : ''} ORDER BY i.id`).all(...(p ? [p.id] : [])) as unknown as Row[];
    return rows.filter((r) => this.store.canSee(actor, r.project_id)).map((r) => this.toItem(r));
  }

  accept(actor: Participant, id: number, options: { project?: string; assignee?: string | null } = {}): IntakeItem {
    const row = this.row(id);
    if (!row) throw new OrcoError('not_found', `No request ${id}`);
    this.reviewer(actor, row.project_id);
    if (row.state !== 'pending') throw new OrcoError('conflict', `Request ${id} was already ${row.state}`);
    const integration = row.source;
    const written = this.store.tickets.create(actor, options.project ?? row.project, {
      title: row.title,
      description: sourced(row.description, integration, row.external_ref, row.url),
      ...(options.assignee ? { assignee: options.assignee } : {}),
    });
    this.store.db.prepare('UPDATE tickets SET source_name = ?, source_ref = ?, source_url = ? WHERE id = ?').run(integration, row.external_ref, row.url, written.ticket.id);
    this.store.db.prepare("UPDATE intake_items SET state = 'accepted', ticket_id = ?, decided_by = ?, updated_at = ? WHERE id = ?").run(written.ticket.id, actor.id, new Date(this.store.now()).toISOString(), id);
    this.store.audit.record(actor, 'intake.accept', { projectId: row.project_id, subject: `intake:${id}`, detail: { ticket: written.ticket.ref } });
    return this.toItem(this.row(id)!);
  }

  dismiss(actor: Participant, id: number): IntakeItem {
    const row = this.row(id);
    if (!row) throw new OrcoError('not_found', `No request ${id}`);
    this.reviewer(actor, row.project_id);
    if (row.state !== 'pending') throw new OrcoError('conflict', `Request ${id} was already ${row.state}`);
    this.store.db.prepare("UPDATE intake_items SET state = 'dismissed', decided_by = ?, updated_at = ? WHERE id = ?").run(actor.id, new Date(this.store.now()).toISOString(), id);
    this.store.audit.record(actor, 'intake.dismiss', { projectId: row.project_id, subject: `intake:${id}` });
    this.store.events.emit('ticket', { projectId: row.project_id, ref: null });
    return this.toItem(this.row(id)!);
  }
}

/** The description with where it came from, so the ticket always links back. */
function sourced(description: string, source: string, ref: string, url: string | null): string {
  const from = `From ${source}: ${url ? `[${ref}](${url})` : ref}`;
  return description ? `${from}\n\n${description}` : from;
}
