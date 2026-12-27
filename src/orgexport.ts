import { randomBytes } from 'node:crypto';
import { MIGRATIONS } from './db.js';
import { OrcoError } from './errors.js';
import type { Participant, Store } from './store.js';
import { hashToken } from './tokens.js';

/*
 * A full organization export for data ownership (#155): people, projects, their statuses, folders,
 * labels, milestones and notes, and every ticket with its comments, history, criteria and files, as
 * one readable JSON bundle plus CSVs for spreadsheets. The matching import rebuilds it in an empty
 * server, with the same ticket numbers, authors and times.
 *
 * Tokens are never exported (only their hashes exist); imported people sign in with a new sign-in
 * link, or with their email through the sign-in proxy or OpenID Connect as before. Rooms, agents'
 * tasks, approvals and settings are not in the bundle: orco backup copies the whole database.
 */
export const EXPORT_FORMAT = 'orco-export';
export const EXPORT_VERSION = 1;

type Row = Record<string, unknown>;

export interface ExportBundle {
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: string;
  schema: number;
  people: { name: string; kind: 'user' | 'agent'; owner: string | null; orgAdmin: boolean; emails: string[]; createdAt: string }[];
  projects: ExportProject[];
}

export interface ExportProject {
  name: string;
  key: string;
  template: string | null;
  codeFeatures: boolean;
  createdBy: string | null;
  createdAt: string;
  nextTicket: number;
  members: { name: string; role: string }[];
  statuses: { name: string; category: string }[];
  folders: { name: string; emoji: string | null; color: string | null }[];
  labels: { name: string; color: string }[];
  milestones: { name: string; description: string; targetDate: string | null }[];
  notes: { title: string; body: string; createdBy: string | null; updatedBy: string | null; createdAt: string; updatedAt: string }[];
  tickets: ExportTicket[];
}

export interface ExportTicket {
  number: number;
  ref: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  estimate: number | null;
  dueDate: string | null;
  assignee: string | null;
  creator: string | null;
  parent: number | null;
  milestone: string | null;
  folder: string | null;
  labels: string[];
  handoff: string;
  handoffBy: string | null;
  handoffAt: string | null;
  blockedReason: string;
  nextStep: string | null;
  progress: number | null;
  private: boolean;
  source: { name: string; ref: string | null; url: string | null } | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  criteria: { text: string; done: boolean; required: boolean }[];
  activity: { kind: string; by: string | null; via: string | null; at: string; body: string | null; detail: unknown }[];
  files: { name: string; mime: string; size: number; sha256: string; uploader: string | null; at: string; activity: number | null; data: string }[];
}

function admin(store: Store, actor: Participant | null): void {
  if (actor && (actor.kind !== 'user' || actor.scope || actor.via || !store.isOrgAdmin(actor))) throw new OrcoError('forbidden', 'Only org admins export or import the whole organization');
}

export function exportOrg(store: Store, actor: Participant | null): ExportBundle {
  admin(store, actor);
  const db = store.db;
  const all = (sql: string, ...p: (string | number)[]) => db.prepare(sql).all(...p) as Row[];
  const names = new Map((all('SELECT id, name FROM participants') as { id: number; name: string }[]).map((r) => [r.id, r.name]));
  const nameOf = (id: unknown) => (id === null || id === undefined ? null : (names.get(Number(id)) ?? null));
  const people = (all('SELECT id, kind, name, owner_id, org_admin, created_at FROM participants WHERE system = 0 ORDER BY id') as {
    id: number;
    kind: 'user' | 'agent';
    name: string;
    owner_id: number | null;
    org_admin: number;
    created_at: string;
  }[]).map((p) => ({
    name: p.name,
    kind: p.kind,
    owner: nameOf(p.owner_id),
    orgAdmin: p.org_admin === 1,
    emails: (all('SELECT identity FROM identities WHERE user_id = ? ORDER BY identity', p.id) as { identity: string }[]).map((i) => i.identity),
    createdAt: p.created_at,
  }));
  const projects = (all('SELECT * FROM projects ORDER BY id') as Row[]).map((p): ExportProject => {
    const pid = Number(p.id);
    const statuses = all('SELECT id, name, category FROM ticket_statuses WHERE project_id = ? ORDER BY position, id', pid) as { id: number; name: string; category: string }[];
    const statusName = new Map(statuses.map((s) => [s.id, s.name]));
    const folders = all('SELECT id, name, emoji, color FROM ticket_folders WHERE project_id = ? ORDER BY position, id', pid) as { id: number; name: string; emoji: string | null; color: string | null }[];
    const folderName = new Map(folders.map((f) => [f.id, f.name]));
    const labels = all('SELECT id, name, color FROM labels WHERE project_id = ? ORDER BY id', pid) as { id: number; name: string; color: string }[];
    const labelName = new Map(labels.map((l) => [l.id, l.name]));
    const milestones = all('SELECT id, name, description, target_date FROM milestones WHERE project_id = ? ORDER BY id', pid) as { id: number; name: string; description: string; target_date: string | null }[];
    const milestoneName = new Map(milestones.map((m) => [m.id, m.name]));
    const tickets = all('SELECT * FROM tickets WHERE project_id = ? ORDER BY number', pid);
    const numberOf = new Map(tickets.map((t) => [Number(t.id), Number(t.number)]));
    return {
      name: String(p.name),
      key: String(p.ticket_key),
      template: (p.template as string | null) ?? null,
      codeFeatures: Number(p.code_features) === 1,
      createdBy: nameOf(p.created_by),
      createdAt: String(p.created_at),
      nextTicket: Number(p.next_ticket),
      members: (all('SELECT user_id, role FROM project_members WHERE project_id = ? ORDER BY user_id', pid) as { user_id: number; role: string }[]).map((m) => ({ name: nameOf(m.user_id)!, role: m.role })),
      statuses: statuses.map((s) => ({ name: s.name, category: s.category })),
      folders: folders.map((f) => ({ name: f.name, emoji: f.emoji, color: f.color })),
      labels: labels.map((l) => ({ name: l.name, color: l.color })),
      milestones: milestones.map((m) => ({ name: m.name, description: m.description, targetDate: m.target_date })),
      notes: (all('SELECT title, body, created_by, updated_by, created_at, updated_at FROM notes WHERE project_id = ? ORDER BY id', pid) as Row[]).map((n) => ({
        title: String(n.title),
        body: String(n.body),
        createdBy: nameOf(n.created_by),
        updatedBy: nameOf(n.updated_by),
        createdAt: String(n.created_at),
        updatedAt: String(n.updated_at),
      })),
      tickets: tickets.map((t): ExportTicket => {
        const tid = Number(t.id);
        const activity = all('SELECT id, actor_id, kind, body, detail, created_at, via FROM ticket_activity WHERE ticket_id = ? ORDER BY id', tid);
        const activityIndex = new Map(activity.map((a, i) => [Number(a.id), i]));
        return {
          number: Number(t.number),
          ref: `${String(p.ticket_key)}-${Number(t.number)}`,
          title: String(t.title),
          description: String(t.description),
          status: statusName.get(Number(t.status_id)) ?? '',
          priority: String(t.priority),
          estimate: (t.estimate as number | null) ?? null,
          dueDate: (t.due_date as string | null) ?? null,
          assignee: nameOf(t.assignee_id),
          creator: nameOf(t.creator_id),
          parent: t.parent_id === null ? null : (numberOf.get(Number(t.parent_id)) ?? null),
          milestone: t.milestone_id === null ? null : (milestoneName.get(Number(t.milestone_id)) ?? null),
          folder: t.folder_id === null ? null : (folderName.get(Number(t.folder_id)) ?? null),
          labels: (all('SELECT label_id FROM ticket_labels WHERE ticket_id = ?', tid) as { label_id: number }[]).map((l) => labelName.get(l.label_id)!).filter(Boolean),
          handoff: String(t.handoff ?? ''),
          handoffBy: nameOf(t.handoff_by),
          handoffAt: (t.handoff_at as string | null) ?? null,
          blockedReason: String(t.blocked_reason ?? ''),
          nextStep: (t.next_step as string | null) ?? null,
          progress: (t.progress as number | null) ?? null,
          private: Number(t.private) === 1,
          source: t.source_name ? { name: String(t.source_name), ref: (t.source_ref as string | null) ?? null, url: (t.source_url as string | null) ?? null } : null,
          createdAt: String(t.created_at),
          updatedAt: String(t.updated_at),
          startedAt: (t.started_at as string | null) ?? null,
          completedAt: (t.completed_at as string | null) ?? null,
          criteria: (all('SELECT text, done, required FROM ticket_criteria WHERE ticket_id = ? ORDER BY position, id', tid) as { text: string; done: number; required: number }[]).map((c) => ({
            text: c.text,
            done: c.done === 1,
            required: c.required === 1,
          })),
          activity: activity.map((a) => ({
            kind: String(a.kind),
            by: nameOf(a.actor_id),
            via: (a.via as string | null) ?? null,
            at: String(a.created_at),
            body: (a.body as string | null) ?? null,
            detail: a.detail === null ? null : (JSON.parse(String(a.detail)) as unknown),
          })),
          files: (all('SELECT activity_id, uploader_id, name, mime, size, sha256, data, created_at FROM ticket_files WHERE ticket_id = ? ORDER BY id', tid) as Row[]).map((f) => ({
            name: String(f.name),
            mime: String(f.mime),
            size: Number(f.size),
            sha256: String(f.sha256),
            uploader: nameOf(f.uploader_id),
            at: String(f.created_at),
            activity: f.activity_id === null ? null : (activityIndex.get(Number(f.activity_id)) ?? null),
            data: Buffer.from(f.data as Uint8Array).toString('base64'),
          })),
        };
      }),
    };
  });
  store.audit.record(actor, 'org.export', { detail: { projects: projects.length, people: people.length } });
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, exportedAt: new Date(store.now()).toISOString(), schema: MIGRATIONS.length, people, projects };
}

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (header: string[], rows: unknown[][]) => [header, ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n';

/** The bundle as CSVs, for a spreadsheet: people, tickets and comments. */
export function exportCsv(bundle: ExportBundle): Record<'people.csv' | 'tickets.csv' | 'comments.csv', string> {
  return {
    'people.csv': csv(
      ['name', 'kind', 'owner', 'org_admin', 'emails', 'created_at'],
      bundle.people.map((p) => [p.name, p.kind, p.owner, p.orgAdmin ? 'yes' : 'no', p.emails.join(' '), p.createdAt]),
    ),
    'tickets.csv': csv(
      ['project', 'ref', 'title', 'status', 'priority', 'assignee', 'folder', 'labels', 'progress', 'created_at', 'completed_at', 'description'],
      bundle.projects.flatMap((p) => p.tickets.map((t) => [p.name, t.ref, t.title, t.status, t.priority, t.assignee, t.folder, t.labels.join(' '), t.progress, t.createdAt, t.completedAt, t.description])),
    ),
    'comments.csv': csv(
      ['project', 'ref', 'by', 'at', 'text'],
      bundle.projects.flatMap((p) => p.tickets.flatMap((t) => t.activity.filter((a) => a.kind === 'comment').map((a) => [p.name, t.ref, a.by, a.at, a.body]))),
    ),
  };
}

/**
 * Rebuilds an export in a server with no projects yet: people (those already here, by name, are
 * kept), projects and every ticket with its number, comments, history, criteria and files. All or
 * nothing.
 */
export function importOrg(store: Store, actor: Participant | null, raw: unknown): { people: number; projects: number; tickets: number; comments: number } {
  admin(store, actor);
  const bundle = raw as ExportBundle;
  if (!bundle || bundle.format !== EXPORT_FORMAT) throw new OrcoError('invalid', 'That is not an Orco export (format orco-export)');
  if (bundle.version > EXPORT_VERSION) throw new OrcoError('invalid', `That export is version ${bundle.version}; this Orco reads up to ${EXPORT_VERSION}. Upgrade Orco first.`);
  const db = store.db;
  if (db.prepare('SELECT 1 FROM projects LIMIT 1').get()) throw new OrcoError('conflict', 'Import into a server with no projects yet; this one already has some');
  const now = new Date(store.now()).toISOString();
  const ids = new Map<string, number>();
  for (const r of db.prepare('SELECT id, name FROM participants').all() as { id: number; name: string }[]) ids.set(r.name, r.id);
  const idOf = (name: string | null | undefined) => (name ? (ids.get(name) ?? null) : null);
  const operator = actor ?? store.orgAdmins()[0] ?? null;
  let people = 0;
  let tickets = 0;
  let comments = 0;
  db.exec('BEGIN');
  try {
    // People first, then agents (they need their owner).
    const addPerson = db.prepare('INSERT INTO participants (kind, name, owner_id, token_hash, org_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const kind of ['user', 'agent'] as const) {
      for (const p of bundle.people.filter((x) => x.kind === kind)) {
        if (ids.has(p.name)) continue;
        const owner = kind === 'agent' ? idOf(p.owner) : null;
        if (kind === 'agent' && owner === null) continue;
        // A random token nobody knows: people sign in with a new link or their email; agents get a new token from their owner.
        const { lastInsertRowid } = addPerson.run(kind, p.name, owner, hashToken(randomBytes(32).toString('hex')), p.orgAdmin ? 1 : 0, p.createdAt || now);
        ids.set(p.name, Number(lastInsertRowid));
        people++;
      }
    }
    const addIdentity = db.prepare('INSERT OR IGNORE INTO identities (identity, user_id, created_by, created_at) VALUES (?, ?, ?, ?)');
    for (const p of bundle.people) for (const e of p.emails ?? []) if (idOf(p.name) !== null) addIdentity.run(e, idOf(p.name), operator?.id ?? null, now);
    for (const p of bundle.projects) {
      const creator = idOf(p.createdBy) ?? operator?.id;
      if (creator === undefined || creator === null) throw new OrcoError('invalid', `Nobody to own project ${p.name}`);
      const { lastInsertRowid } = db
        .prepare('INSERT INTO projects (name, created_by, created_at, ticket_key, next_ticket, template, code_features) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(p.name, creator, p.createdAt || now, p.key, p.nextTicket, p.template, p.codeFeatures === false ? 0 : 1);
      const pid = Number(lastInsertRowid);
      const member = db.prepare('INSERT OR IGNORE INTO project_members (project_id, user_id, role) VALUES (?, ?, ?)');
      for (const m of p.members) if (idOf(m.name) !== null) member.run(pid, idOf(m.name), m.role);
      if (actor) member.run(pid, actor.id, 'admin');
      db.prepare("INSERT INTO rooms (project_id, name, created_by) VALUES (?, 'general', ?)").run(pid, creator);
      const statusIds = new Map<string, number>();
      p.statuses.forEach((s, i) => statusIds.set(s.name, Number(db.prepare('INSERT INTO ticket_statuses (project_id, name, category, position) VALUES (?, ?, ?, ?)').run(pid, s.name, s.category, i).lastInsertRowid)));
      const folderIds = new Map<string, number>();
      p.folders.forEach((f, i) =>
        folderIds.set(f.name, Number(db.prepare('INSERT INTO ticket_folders (project_id, name, emoji, color, position, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(pid, f.name, f.emoji, f.color, i, now).lastInsertRowid)),
      );
      const labelIds = new Map<string, number>();
      for (const l of p.labels) labelIds.set(l.name, Number(db.prepare('INSERT INTO labels (project_id, name, color) VALUES (?, ?, ?)').run(pid, l.name, l.color).lastInsertRowid));
      const milestoneIds = new Map<string, number>();
      for (const m of p.milestones) milestoneIds.set(m.name, Number(db.prepare('INSERT INTO milestones (project_id, name, description, target_date, created_at) VALUES (?, ?, ?, ?, ?)').run(pid, m.name, m.description, m.targetDate, now).lastInsertRowid));
      for (const n of p.notes) {
        const by = idOf(n.createdBy) ?? creator;
        db.prepare('INSERT INTO notes (project_id, title, body, created_by, updated_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(pid, n.title, n.body, by, idOf(n.updatedBy) ?? by, n.createdAt, n.updatedAt);
      }
      const ticketIds = new Map<number, number>();
      const fallbackStatus = statusIds.values().next().value;
      for (const t of p.tickets) {
        const status = statusIds.get(t.status) ?? fallbackStatus;
        if (status === undefined) throw new OrcoError('invalid', `Project ${p.name} has tickets but no statuses`);
        const { lastInsertRowid: tid } = db
          .prepare(
            `INSERT INTO tickets (project_id, number, title, description, status_id, priority, estimate, due_date, assignee_id, creator_id, milestone_id, folder_id, sort,
               created_at, updated_at, started_at, completed_at, status_changed_at, handoff, handoff_by, handoff_at, blocked_reason, next_step, progress, private, source_name, source_ref, source_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            pid,
            t.number,
            t.title,
            t.description,
            status,
            t.priority || 'none',
            t.estimate,
            t.dueDate,
            idOf(t.assignee),
            idOf(t.creator) ?? creator,
            t.milestone ? (milestoneIds.get(t.milestone) ?? null) : null,
            t.folder ? (folderIds.get(t.folder) ?? null) : null,
            t.number,
            t.createdAt,
            t.updatedAt,
            t.startedAt,
            t.completedAt,
            t.updatedAt,
            t.handoff ?? '',
            idOf(t.handoffBy),
            t.handoffAt,
            t.blockedReason ?? '',
            t.nextStep,
            t.progress,
            t.private ? 1 : 0,
            t.source?.name ?? null,
            t.source?.ref ?? null,
            t.source?.url ?? null,
          );
        ticketIds.set(t.number, Number(tid));
        tickets++;
        for (const l of t.labels) if (labelIds.has(l)) db.prepare('INSERT OR IGNORE INTO ticket_labels (ticket_id, label_id) VALUES (?, ?)').run(tid, labelIds.get(l)!);
        t.criteria.forEach((c, i) => db.prepare('INSERT INTO ticket_criteria (ticket_id, text, done, position, required) VALUES (?, ?, ?, ?, ?)').run(tid, c.text, c.done ? 1 : 0, i, c.required ? 1 : 0));
        const activityIds: number[] = [];
        for (const a of t.activity) {
          const { lastInsertRowid: aid } = db
            .prepare('INSERT INTO ticket_activity (ticket_id, actor_id, kind, body, detail, created_at, via) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(tid, idOf(a.by), a.kind, a.body, a.detail === null || a.detail === undefined ? null : JSON.stringify(a.detail), a.at, a.via);
          activityIds.push(Number(aid));
          if (a.kind === 'comment') comments++;
        }
        for (const f of t.files) {
          db.prepare('INSERT INTO ticket_files (project_id, ticket_id, activity_id, uploader_id, name, mime, size, sha256, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
            pid,
            tid,
            f.activity === null ? null : (activityIds[f.activity] ?? null),
            idOf(f.uploader) ?? creator,
            f.name,
            f.mime,
            f.size,
            f.sha256,
            Buffer.from(f.data, 'base64'),
            f.at,
          );
        }
      }
      for (const t of p.tickets) if (t.parent !== null && ticketIds.has(t.parent)) db.prepare('UPDATE tickets SET parent_id = ? WHERE id = ?').run(ticketIds.get(t.parent)!, ticketIds.get(t.number)!);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  store.audit.record(actor, 'org.import', { detail: { people, projects: bundle.projects.length, tickets } });
  store.events.emit('structure');
  return { people, projects: bundle.projects.length, tickets, comments };
}
