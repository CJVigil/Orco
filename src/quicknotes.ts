import { OrcoError } from './errors.js';
import type { Participant, Store } from './store.js';

/*
 * Quick notes (#161): a two-minute question and its answer, logged without opening a ticket. Done
 * the moment it is saved: it never shows on the board or in open counts. Quick notes are searchable,
 * listed under "Also answered" in day and week reports, and one action turns one into a ticket when
 * it grows, keeping its text.
 */
export interface QuickNote {
  id: number;
  project: string;
  question: string;
  answer: string;
  by: string;
  at: string;
  /** The ticket it became, if it grew into one. */
  ticket: string | null;
}

const MAX = 1000;

interface Row {
  id: number;
  project: string;
  question: string;
  answer: string;
  by: string;
  created_at: string;
  ticket_key: string | null;
  ticket_number: number | null;
}

const SELECT = `
  SELECT q.id, p.name AS project, q.question, q.answer, a.name AS by, q.created_at, tp.ticket_key, t.number AS ticket_number
  FROM quick_notes q JOIN projects p ON p.id = q.project_id JOIN participants a ON a.id = q.author_id
  LEFT JOIN tickets t ON t.id = q.ticket_id LEFT JOIN projects tp ON tp.id = t.project_id
`;

const clean = (v: unknown, what: string) => {
  const text = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!text) throw new OrcoError('invalid', `Say ${what} in a line`);
  if (text.length > MAX) throw new OrcoError('invalid', `${what[0]!.toUpperCase()}${what.slice(1)} can be at most ${MAX} characters`);
  return text;
};

export class QuickNotes {
  constructor(private readonly store: Store) {}

  private toNote(r: Row): QuickNote {
    return { id: r.id, project: r.project, question: r.question, answer: r.answer, by: r.by, at: r.created_at, ticket: r.ticket_key ? `${r.ticket_key}-${r.ticket_number}` : null };
  }

  add(actor: Participant, project: string, input: { question: string; answer: string }): QuickNote {
    const p = this.store.visibleProject(actor, project);
    this.store.assertWrite(actor, p.id);
    const question = clean(this.store.maskInput(actor, input.question), 'what was asked');
    const answer = clean(this.store.maskInput(actor, input.answer), 'the answer');
    const { lastInsertRowid } = this.store.db
      .prepare('INSERT INTO quick_notes (project_id, author_id, question, answer, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(p.id, actor.id, question, answer, new Date(this.store.now()).toISOString());
    this.store.audit.record(actor, 'quick_note.add', { projectId: p.id, subject: `quick_note:${lastInsertRowid}` });
    return this.get(actor, Number(lastInsertRowid));
  }

  get(actor: Participant, id: number): QuickNote {
    const row = this.store.db.prepare(`${SELECT} WHERE q.id = ?`).get(id) as unknown as (Row & { project_id?: number }) | undefined;
    const projectId = (this.store.db.prepare('SELECT project_id FROM quick_notes WHERE id = ?').get(id) as { project_id: number } | undefined)?.project_id;
    if (!row || projectId === undefined || !this.store.canSee(actor, projectId)) throw new OrcoError('not_found', `No quick note ${id}`);
    return this.toNote(row);
  }

  /** A project's quick notes, newest first, optionally within a time window. */
  list(actor: Participant, project: string, window: { from?: string; to?: string; limit?: number } = {}): QuickNote[] {
    const p = this.store.visibleProject(actor, project);
    const where = ['q.project_id = ?'];
    const params: (string | number)[] = [p.id];
    if (window.from) {
      where.push('q.created_at >= ?');
      params.push(window.from);
    }
    if (window.to) {
      where.push('q.created_at < ?');
      params.push(window.to);
    }
    const limit = Math.min(Math.max(window.limit ?? 100, 1), 500);
    return (this.store.db.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY q.id DESC LIMIT ?`).all(...params, limit) as unknown as Row[]).map((r) => this.toNote(r));
  }

  /** It grew: a normal ticket with the question as its title and both lines in its description. */
  toTicket(actor: Participant, id: number): { note: QuickNote; ticket: string } {
    const note = this.get(actor, id);
    if (note.ticket) throw new OrcoError('conflict', `Quick note ${id} is already ${note.ticket}`);
    const title = note.question.length > 70 ? `${note.question.slice(0, 67).trimEnd()}…` : note.question;
    const written = this.store.tickets.create(actor, note.project, {
      title,
      description: `From a quick note by ${note.by} (${note.at.slice(0, 10)}).\n\n**Asked:** ${note.question}\n\n**Answer:** ${note.answer}`,
    });
    this.store.db.prepare('UPDATE quick_notes SET ticket_id = ? WHERE id = ?').run(written.ticket.id, id);
    return { note: this.get(actor, id), ticket: written.ticket.ref };
  }
}
