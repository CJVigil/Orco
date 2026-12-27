import { OrcoError } from './errors.js';
import type { Participant, Store } from './store.js';
import type { StatusCategory } from './tickets.js';

/*
 * Project templates (#158): what a new project starts with. "software" is Orco's usual board;
 * "team" is for operations and other non-software teams: To do, Doing, Waiting, Done, a few folders,
 * and no code links on tickets. Org admins change these or add their own.
 */
export interface ProjectTemplate {
  name: string;
  description: string;
  statuses: { name: string; category: StatusCategory }[];
  folders: string[];
  /** Commits, branches and deploys on tickets. */
  code: boolean;
  builtIn: boolean;
}

const CATEGORIES: StatusCategory[] = ['backlog', 'unstarted', 'started', 'completed', 'canceled'];

export const BUILT_IN_TEMPLATES: Omit<ProjectTemplate, 'builtIn'>[] = [
  {
    name: 'software',
    description: 'Backlog, Todo, In Progress, In Review, Done; commits and deploys on tickets',
    statuses: [
      { name: 'Backlog', category: 'backlog' },
      { name: 'Todo', category: 'unstarted' },
      { name: 'In Progress', category: 'started' },
      { name: 'In Review', category: 'started' },
      { name: 'Done', category: 'completed' },
      { name: 'Canceled', category: 'canceled' },
    ],
    folders: [],
    code: true,
  },
  {
    name: 'team',
    description: 'To do, Doing, Waiting, Done; a few folders; no code links',
    statuses: [
      { name: 'To do', category: 'unstarted' },
      { name: 'Doing', category: 'started' },
      { name: 'Waiting', category: 'started' },
      { name: 'Done', category: 'completed' },
      { name: 'Canceled', category: 'canceled' },
    ],
    folders: ['Requests', 'Maintenance', 'General'],
    code: false,
  },
];

const KEY = 'project_templates';
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

export class ProjectTemplates {
  constructor(private readonly store: Store) {}

  private stored(): Record<string, Omit<ProjectTemplate, 'name' | 'builtIn'> | null> {
    const row = this.store.db.prepare('SELECT value FROM org_settings WHERE key = ?').get(KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as Record<string, Omit<ProjectTemplate, 'name' | 'builtIn'> | null>) : {};
  }

  list(): ProjectTemplate[] {
    const stored = this.stored();
    const out = new Map<string, ProjectTemplate>();
    for (const t of BUILT_IN_TEMPLATES) out.set(t.name, { ...t, ...(stored[t.name] ?? {}), name: t.name, builtIn: true });
    for (const [name, t] of Object.entries(stored)) if (t && !out.has(name)) out.set(name, { ...t, name, builtIn: false });
    return [...out.values()];
  }

  get(name: string | undefined): ProjectTemplate {
    const t = this.list().find((x) => x.name === (name ?? 'software').trim().toLowerCase());
    if (!t) throw new OrcoError('not_found', `No template ${name}; templates are ${this.list().map((x) => x.name).join(', ')}`);
    return t;
  }

  /** Org admins change a template or add one. People only. */
  set(actor: Participant, name: string, input: { description?: unknown; statuses?: unknown; folders?: unknown; code?: unknown }): ProjectTemplate {
    if (actor.kind !== 'user' || actor.scope || actor.via || !this.store.isOrgAdmin(actor)) throw new OrcoError('forbidden', 'Only org admins change project templates');
    const n = String(name ?? '').trim().toLowerCase();
    if (!NAME.test(n)) throw new OrcoError('invalid', 'Name a template with lower-case letters, digits and dashes');
    if (!Array.isArray(input.statuses) || !input.statuses.length || input.statuses.length > 12) throw new OrcoError('invalid', 'A template has 1 to 12 statuses');
    const statuses = input.statuses.map((s) => {
      const st = s as { name?: unknown; category?: unknown };
      const sname = String(st.name ?? '').trim();
      if (!sname || sname.length > 40) throw new OrcoError('invalid', 'Each status has a name of at most 40 characters');
      if (!CATEGORIES.includes(st.category as StatusCategory)) throw new OrcoError('invalid', `A status category is one of ${CATEGORIES.join(', ')}`);
      return { name: sname, category: st.category as StatusCategory };
    });
    if (new Set(statuses.map((s) => s.name.toLowerCase())).size !== statuses.length) throw new OrcoError('invalid', 'Status names must differ');
    if (!statuses.some((s) => s.category === 'completed')) throw new OrcoError('invalid', 'A template needs a status for finished work (category completed)');
    const folders = Array.isArray(input.folders) ? input.folders.map((f) => String(f).trim()).filter(Boolean).slice(0, 20) : [];
    const template = { description: String(input.description ?? '').slice(0, 200), statuses, folders, code: input.code !== false };
    const stored = this.stored();
    stored[n] = template;
    this.store.db.prepare('INSERT INTO org_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(KEY, JSON.stringify(stored));
    this.store.audit.record(actor, 'project_template.set', { subject: `template:${n}`, detail: template });
    return this.get(n);
  }

  /** Back to the built-in one, or gone for an org's own template. */
  reset(actor: Participant, name: string): void {
    if (actor.kind !== 'user' || actor.scope || actor.via || !this.store.isOrgAdmin(actor)) throw new OrcoError('forbidden', 'Only org admins change project templates');
    const stored = this.stored();
    if (!(name in stored)) throw new OrcoError('not_found', `${name} has no changes to undo`);
    delete stored[name];
    this.store.db.prepare('INSERT INTO org_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(KEY, JSON.stringify(stored));
    this.store.audit.record(actor, 'project_template.reset', { subject: `template:${name}` });
  }
}
