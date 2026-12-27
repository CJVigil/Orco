// "My tasks" (#154): the simple view for people outside engineering. What is mine (with status and
// progress right there), and how far each project is, with its team board one click away. No agents,
// rooms, locks or approvals. DOM built with el() only.

export function createMine(ctx) {
  const { api, el, $, notify } = ctx;
  const root = $('mine-view');
  const plans = new Map();
  const PROGRESS = [['', 'Progress'], ...[0, 10, 25, 50, 75, 90, 100].map((n) => [String(n), `${n}%`])];

  const select = (value, options, onchange, label) =>
    el('select', { 'aria-label': label, onchange: (e) => onchange(e.target.value) }, options.map(([v, text]) => el('option', { value: v, text, selected: String(v) === String(value) })));

  async function plan(project) {
    if (!plans.has(project)) plans.set(project, await api(`/projects/${encodeURIComponent(project)}/plan`));
    return plans.get(project);
  }

  async function save(ref, body) {
    try {
      await api(`/tickets/${encodeURIComponent(ref)}`, { method: 'POST', body });
      await show();
    } catch (err) {
      notify(err.message);
    }
  }

  function row(t, statuses) {
    return el(
      'li',
      { class: 'mine-row' },
      el('a', { class: 'mine-title', href: `#~${t.project}/${t.ref}`, text: t.title }),
      el('span', { class: 'muted small', text: ` ${t.ref}` }),
      el('span', { class: 'spacer' }),
      select(t.status.name, statuses.filter((s) => s.category !== 'canceled').map((s) => [s.name, s.name]), (v) => void save(t.ref, { status: v }), `Status of ${t.title}`),
      t.criteria?.total
        ? el('span', { class: 'meta-pill', title: 'From its checklist', text: `${t.progress?.percent ?? 0}%` })
        : select(t.manualProgress ?? '', PROGRESS, (v) => void save(t.ref, { progress: v === '' ? null : Number(v) }), `Progress of ${t.title}`),
    );
  }

  async function show() {
    root.replaceChildren(el('p', { class: 'muted small', text: 'Loading…' }));
    try {
      const [mine, projects] = await Promise.all([api('/tickets?assignee=me&open=1'), api('/projects')]);
      const byProject = new Map();
      for (const t of mine) byProject.set(t.project, [...(byProject.get(t.project) ?? []), t]);
      const sections = [];
      for (const [project, list] of byProject) {
        const { statuses } = await plan(project);
        sections.push(el('section', { class: 'mine-group' }, el('h3', {}, el('a', { href: `#~${project}/board`, text: project })), el('ul', { class: 'mine-list' }, list.map((t) => row(t, statuses)))));
      }
      // How far each project is: done out of everything not canceled.
      const progress = await Promise.all(
        projects.map(async (p) => {
          const [open, done] = await Promise.all([
            api(`/tickets?project=${encodeURIComponent(p.name)}&open=1&limit=500`),
            api(`/tickets?project=${encodeURIComponent(p.name)}&category=completed&limit=500`),
          ]);
          const total = open.length + done.length;
          return { name: p.name, open: open.length, done: done.length, percent: total ? Math.round((done.length / total) * 100) : 0 };
        }),
      );
      root.replaceChildren(
        el('div', { class: 'mine-head' }, el('h2', { text: 'My tasks' }), el('span', { class: 'muted small', text: mine.length ? `${mine.length} open` : '' })),
        ...(sections.length ? sections : [el('p', { class: 'muted', text: 'Nothing assigned to you right now.' })]),
        el('h2', { class: 'mine-projects-head', text: 'Projects' }),
        el(
          'ul',
          { class: 'mine-projects' },
          progress.map((p) =>
            el(
              'li',
              { class: 'mine-project' },
              el('div', { class: 'mine-project-top' }, el('strong', { text: p.name }), el('span', { class: 'muted small', text: `${p.done} done · ${p.open} open · ${p.percent}%` }), el('span', { class: 'spacer' }), el('a', { class: 'button small', href: `#~${p.name}/board`, text: 'Team board' })),
              el('div', { class: 'mine-bar', role: 'progressbar', 'aria-valuenow': String(p.percent), 'aria-valuemin': '0', 'aria-valuemax': '100' }, el('span', { style: `width: ${p.percent}%` })),
            ),
          ),
        ),
      );
    } catch (err) {
      root.replaceChildren(el('p', { class: 'error', text: err.message }));
    }
  }

  return { show };
}
