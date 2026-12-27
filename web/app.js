import { guardDom, replace } from './dom.js';
import { skeleton } from './skeleton.js';
import { attachMentionAutocomplete, attachSuggest } from './autocomplete.js';
import { commandSuggestions, parseCommand } from './commands.js';
import { createPalette } from './palette.js';
import { icon } from './icons.js';
import { voiceButton } from './voice.js';
import { quoteText } from './quotes.js';
import { openLightbox, prepareImage } from './photos.js';
import { actionBar } from './actions.js';
import { hold } from './undo.js';
import { createDrafts, createOutbox, newKey, retryable } from './drafts.js';
import { catchBigPastes, MAX_MESSAGE_CHARS } from './paste.js';
import { codeChildren, renderMarkdown } from './markdown.js';
import * as notify from './notify.js';
import { createGuide } from './guide.js';
import { createNeeds } from './needs.js';
import { createMine } from './mine.js';
import { createPortfolio } from './portfolio.js';
import { createTickets } from './tickets.js';

// Before anything renders: null children never become the text "null" (#147).
guardDom();

const $ = (id) => document.getElementById(id);
const GROUP_MS = 5 * 60 * 1000;
const PAGE = 50;

const state = {
  me: null,
  projects: [],
  rooms: [],
  room: null,
  messages: [],
  thread: null,
  threadMessages: [],
  panel: null,
  unread: new Map(),
  /** Who is here and whether they are running, by name: for the hints on task cards. */
  status: new Map(),
  mentioned: new Map(),
  view: 'room',
  loadedRef: null,
};

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, options = {}) {
  const res = await fetch(`api${path}`, {
    ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || res.statusText);
  return data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    // Through the CSSOM: the page's CSP (style-src 'self') drops style attributes set any other way.
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined) node.append(child);
  return node;
}

for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));

// Muted, mid-tone colors that keep white initials readable in both themes.
const AVATAR_COLORS = ['#5b63c7', '#3d7f6b', '#a2683a', '#7a5aa8', '#3f77a6', '#a24f6c', '#5f7a3c', '#6b6b78'];

function hue(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function avatar(name, kind) {
  const node = el('span', { class: `avatar ${kind === 'agent' ? 'agent' : ''}`, 'aria-hidden': 'true', text: name[0].toUpperCase() });
  node.style.background = AVATAR_COLORS[Math.floor(hue(name) / 45) % AVATAR_COLORS.length];
  return node;
}

function formatTime(iso) {
  const date = new Date(iso);
  const now = new Date();
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (date.toDateString() === now.toDateString()) return time;
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

function codeBlock(code, lang) {
  const copy = el('button', {
    class: 'ghost small code-copy',
    type: 'button',
    text: 'Copy',
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(code);
        copy.textContent = 'Copied';
        setTimeout(() => (copy.textContent = 'Copy'), 1500);
      } catch {
        copy.textContent = 'Copy failed';
      }
    },
  });
  // A diff gets its added and removed lines colored (#92); anything else stays plain text.
  const code_ = el('code', {}, codeChildren(code, lang, (tag, props, children) => el(tag, props, children)));
  return el('div', { class: 'code-block' }, el('div', { class: 'code-head' }, el('span', { text: lang || 'text' }), copy), el('pre', {}, code_));
}

/** A file path like src/app.js:12 as a chip that copies itself. */
function pathChip(text) {
  return el('button', {
    class: 'path-chip',
    type: 'button',
    title: `Copy ${text}`,
    text,
    onclick: (event) => {
      event.stopPropagation();
      const node = event.currentTarget;
      void navigator.clipboard
        ?.writeText(text)
        .then(() => {
          node.classList.add('copied');
          setTimeout(() => node.classList.remove('copied'), 1200);
        })
        .catch(() => {});
    },
  });
}

/** About how many lines a rendered block takes, for folding at block boundaries. */
function blockLines(node) {
  if (node.matches('.code-block, pre')) return node.querySelector('code')?.textContent.split('\n').length + 1 || 2;
  if (node.matches('.md-work')) return node.querySelectorAll('.md-work-head, .md-work-result').length;
  if (node.matches('ul, ol')) return node.children.length;
  return Math.max(1, Math.ceil(node.textContent.length / 110)) + node.querySelectorAll('br').length;
}

/**
 * A message over about 8 lines shows its first lines, with "Show more" (#84). When its first blocks
 * fit, it folds between blocks, so a Claude Code style turn collapses to its headline and work rows
 * and a diff or code block shows whole or not at all (#92); one long block is clamped instead.
 */
function foldedBody(text) {
  const body = el('div', { class: 'msg-body md' }, richText(text, { headline: true }));
  const lines = text.split('\n').length;
  if (lines <= 8 && text.length <= 960) return body;
  const blocks = [...body.children];
  let used = 0;
  const cut = blocks.findIndex((node) => (used += blockLines(node)) > 8);
  if (cut > 0) {
    const hidden = blocks.slice(cut);
    const rest = hidden.reduce((n, node) => n + blockLines(node), 0);
    const label = `Show more (${rest} line${rest === 1 ? '' : 's'})`;
    for (const node of hidden) node.hidden = true;
    const more = el('button', {
      class: 'link-button small',
      type: 'button',
      text: label,
      onclick: () => {
        const open = hidden[0].hidden;
        for (const node of hidden) node.hidden = !open;
        more.textContent = open ? 'Show less' : label;
      },
    });
    return el('div', { class: 'foldable' }, body, more);
  }
  body.classList.add('clamped');
  const more = el('button', {
    class: 'link-button small',
    type: 'button',
    text: `Show more (${lines} line${lines === 1 ? '' : 's'})`,
    onclick: () => {
      const open = body.classList.toggle('clamped') === false;
      more.textContent = open ? 'Show less' : `Show more (${lines} line${lines === 1 ? '' : 's'})`;
    },
  });
  return el('div', { class: 'foldable' }, body, more);
}

/** Message text as elements; with headline, a longer text's first line reads as its headline (#92). */
function richText(text, { headline = false } = {}) {
  return renderMarkdown(text, {
    h: (tag, props, children) => el(tag, props, children),
    headline,
    codeBlock,
    path: pathChip,
    mention: (name) => {
      const everyone = name === 'all';
      const self = name === state.me.name || (everyone && state.me.kind === 'user');
      return el('span', { class: `mention${self ? ' mention-self' : ''}`, text: `@${name}`, title: everyone ? 'Everyone in this room' : self ? 'You' : name });
    },
    ticket: ticketLink,
    quote: (source, excerpt) =>
      el('button', {
        class: 'quote-source',
        type: 'button',
        title: 'Show the original',
        text: `— ${source.kind === 'message' ? `message ${source.id}` : source.kind === 'comment' ? `comment on ${source.ref}` : source.ref}`,
        onclick: () => void jumpToQuote(source, excerpt),
      }),
  });
}

function ticketLink(key, number) {
  const project = state.projects.find((p) => p.ticketKey === key);
  if (!project) return null;
  const ref = `${key}-${number}`;
  return el('a', {
    class: 'ticket-link',
    href: `#~${project.name}/list`,
    title: `Open ${ref}`,
    text: ref,
    onclick: (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      $('sidebar').classList.remove('open');
      void tickets.openTicket(ref);
    },
  });
}

function dayLabel(iso) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

function withDays(messages, render) {
  const out = [];
  messages.forEach((m, i) => {
    const prev = messages[i - 1];
    const newDay = !prev || new Date(prev.createdAt).toDateString() !== new Date(m.createdAt).toDateString();
    if (newDay) out.push(el('li', { class: 'day-divider', role: 'separator' }, el('span', { text: dayLabel(m.createdAt) })));
    out.push(render(m, newDay ? null : prev));
  });
  return out;
}

function renderMessage(message, previous, { inThread = false } = {}) {
  seen.add(message.id);
  const continued =
    previous &&
    previous.author === message.author &&
    new Date(message.createdAt) - new Date(previous.createdAt) < GROUP_MS;
  const mentionsMe = message.mentions.includes(state.me.name);
  const images = (message.attachments || []).filter((a) => a.mime !== 'text/plain');
  const files = (message.attachments || []).filter((a) => a.mime === 'text/plain');
  const node = el(
    'li',
    {
      class: `msg${continued ? ' continued' : ''}${mentionsMe ? ' mentions-me' : ''}${isStatusLine(message) ? ' msg-status' : ''}`,
      'data-id': message.id,
    },
    avatar(message.author, message.authorKind),
    el(
      'div',
      { class: 'msg-head' },
      el('span', { class: 'author', text: message.author }),
      message.authorKind === 'agent' ? el('span', { class: 'tag', text: 'Agent' }) : null,
      message.owner ? el('span', { class: 'owner', text: `owned by ${message.owner}` }) : null,
      el('time', { class: 'time', datetime: message.createdAt, title: new Date(message.createdAt).toLocaleString(), text: formatTime(message.createdAt) }),
      message.editedAt ? el('span', { class: 'edited muted small', title: `Edited ${new Date(message.editedAt).toLocaleString()}`, text: '(edited)' }) : null,
    ),
    message.text ? foldedBody(message.text) : null,
    message.text ? artifactCards(message.text) : null,
    message.text ? outlinePreviews(message.text) : null,
    message.external ? externalBlock(message.external) : null,
    images.length
      ? el(
          'div',
          { class: 'images' },
          images.map((image, i) =>
            el(
              'a',
              {
                href: `api/attachments/${image.id}`,
                target: '_blank',
                rel: 'noopener',
                title: image.name,
                // Opens in the app's viewer (#127): zoom, pan, swipe between this message's images.
                onclick: (event) => {
                  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  openLightbox(el, icon, images.map((im) => ({ url: `api/attachments/${im.id}`, name: im.name })), i);
                },
              },
              el('img', { src: `api/attachments/${image.id}`, alt: image.name, loading: 'lazy' }),
            ),
          ),
        )
      : null,
    files.length ? el('div', { class: 'files' }, files.map(fileChip)) : null,
    message.task ? taskCard(message) : null,
    message.approval ? approvalCard(message) : null,
    message.question ? questionCard(message) : null,
    message.review ? reviewCard(message) : null,
  );
  if (!inThread) {
    node.append(
      el(
        'div',
        { class: 'msg-actions' },
        el('button', { class: 'ghost small', type: 'button', text: 'Reply in thread', onclick: () => openThread(message) }),
        el('button', { class: 'ghost small', type: 'button', text: 'Copy link', title: 'Copy a link to this message', onclick: () => void copyLink(`!m/${message.id}`) }),
        // An outage reported here becomes an incident with its postmortem to write (#114).
        message.projectId !== null && state.me.kind === 'user' ? el('button', { class: 'ghost small', type: 'button', text: 'Incident', title: 'Open an incident ticket from this message', onclick: () => void startIncident(message) }) : null,
      ),
    );
    if (message.replyCount > 0) {
      node.append(
        el('button', {
          class: 'ghost replies',
          type: 'button',
          text: `${message.replyCount} ${message.replyCount === 1 ? 'reply' : 'replies'}`,
          onclick: () => openThread(message),
        }),
      );
    }
  }
  return node;
}

/** Cards for Outline links in a message (#145): title and summary, read with the server's key. */
const outlineCache = new Map();
function outlinePreviews(text) {
  const base = state.me?.outline;
  if (!base) return null;
  const links = [...new Set(text.match(/https?:\/\/[^\s<>()]+/g) ?? [])].filter((u) => u.startsWith(`${base}/doc/`)).slice(0, 3);
  if (!links.length) return null;
  return el(
    'div',
    { class: 'outline-previews' },
    links.map((url) => {
      const card = el('a', { class: 'outline-card', href: url, target: '_blank', rel: 'noopener noreferrer' }, el('span', { class: 'small muted', text: 'Outline' }));
      const fill = (p) => p && card.replaceChildren(el('span', { class: 'small muted', text: 'Outline' }), el('strong', { text: p.title }), el('span', { class: 'small', text: p.summary }));
      if (!outlineCache.has(url)) outlineCache.set(url, api(`/outline/preview?url=${encodeURIComponent(url)}`).catch(() => null));
      void outlineCache.get(url).then(fill);
      return card;
    }),
  );
}

/** A task's own update ("Task #12 done.", "Task #13 cancelled. Stopped with…"): shown as one quiet line. */
function isStatusLine(message) {
  return !message.task && !message.approval && !message.question && !message.review && !(message.attachments || []).length && /^(@[a-z0-9-]+ )?Task #\d+ (done|failed|cancelled|declined|accepted)\./.test(message.text ?? '');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const DIFF_NAME = /\.(diff|patch)$/i;
// Terminal colour codes in logs are noise in a browser.
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/**
 * Prompt links (#118): /new?project=&title=&body=&folder=&assignee= opens a new-ticket draft, and
 * /ask?agent=&prompt=&ticket= puts a task for an agent in the composer. Nothing is created or sent
 * until the reader presses Create or Send, and the reader's own access applies.
 */
async function openPromptLink(spec) {
  const [kind, query] = spec.split('?');
  const q = new URLSearchParams(query);
  const cut = (v, n) => (v ?? '').slice(0, n);
  if (kind === 'new') {
    const project = q.get('project') ?? state.room?.project;
    if (!project || !state.projects.some((p) => p.name === project)) return toast(`You are not in a project named ${project ?? '(none)'}`);
    const formFields = Object.fromEntries([...q].filter(([k]) => k.startsWith('f.')).map(([k, v]) => [k.slice(2), cut(v, 1000)]));
    await tickets.openNewTicket({ project, title: cut(q.get('title'), 200), description: cut(q.get('body'), 5000), folder: q.get('folder') || undefined, assignee: q.get('assignee') || undefined, form: q.get('form') || undefined, formFields });
    return;
  }
  const agent = (q.get('agent') ?? '').replace(/^@/, '');
  const ticket = q.get('ticket') ?? '';
  const project = /^[A-Za-z]/.test(ticket) ? state.projects.find((p) => ticket.toUpperCase().startsWith(`${(p.ticketKey ?? '').toUpperCase()}-`))?.name : null;
  const room = state.rooms.find((r) => r.project === (project ?? state.room?.project ?? null) && r.name === 'general') ?? state.room;
  if (room && room.ref !== state.room?.ref) {
    location.hash = `#${room.ref}`;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const box = $('composer-text');
  box.value = `/task @${agent} ${cut(q.get('prompt'), 4000)}${ticket ? ` (${ticket})` : ''}`;
  box.focus();
  toast('A task draft from a link: read it, then press Send');
}

async function startIncident(message) {
  const project = message.room.split('/')[0];
  const title = prompt('What is the incident? (one line)', message.text.split('\n')[0].slice(0, 120));
  if (!title?.trim()) return;
  try {
    const ticket = await api(`/projects/${encodeURIComponent(project)}/incidents`, { method: 'POST', body: { title, messageId: message.id } });
    toast(`${ticket.ref} opened: fill in its postmortem before it closes`);
    void tickets.openTicket(ticket.ref);
  } catch (err) {
    toast(err.message);
  }
}

/** A text attachment's contents as text, with a diff coloured line by line. */
async function fileText(file) {
  try {
    const res = await fetch(`api/attachments/${file.id}`, { credentials: 'same-origin' });
    if (!res.ok) throw new Error(res.statusText);
    const text = (await res.text()).replace(ANSI, '');
    const lines = text.split('\n');
    const diff = DIFF_NAME.test(file.name);
    return el(
      'pre',
      {},
      lines.map((line, i) =>
        el('span', {
          class: diff ? (line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : line.startsWith('@@') ? 'hunk' : '') : '',
          text: `${line}${i < lines.length - 1 ? '\n' : ''}`,
        }),
      ),
    );
  } catch (err) {
    return el('p', { class: 'muted small', text: `Could not load the file: ${err.message}` });
  }
}

/** A text attachment: name and size. The name opens it beside the conversation; Show opens it in place. */
function fileChip(file) {
  const body = el('div', { class: 'file-view', hidden: true });
  let loaded = false;
  const toggle = el('button', {
    class: 'ghost small',
    type: 'button',
    text: 'Show',
    'aria-expanded': 'false',
    onclick: async () => {
      const open = body.hidden;
      body.hidden = !open;
      toggle.textContent = open ? 'Hide' : 'Show';
      toggle.setAttribute('aria-expanded', String(open));
      if (!open || loaded) return;
      loaded = true;
      body.replaceChildren(await fileText(file));
    },
  });
  return el(
    'div',
    { class: 'file-chip' },
    el(
      'div',
      { class: 'file-head' },
      icon('file'),
      el('button', { class: 'file-name', type: 'button', title: 'Open beside the conversation', text: file.name, onclick: () => void openViewer({ kind: 'file', file }) }),
      el('span', { class: 'muted small', text: formatBytes(file.size) }),
      toggle,
      el('a', { class: 'ghost small button-link', href: `api/attachments/${file.id}`, download: file.name, text: 'Download' }),
    ),
    body,
  );
}

/*
 * Shared artifacts (#99): pages agents and people publish. HTML and charts load from the render
 * route inside a frame with sandbox="allow-scripts" (no same-origin), and the route's own CSP keeps
 * them off the network, so a page cannot use this session. Markdown renders here, as text.
 */
async function openArtifact(id, version) {
  const mine = ++viewerSeq;
  let artifact;
  try {
    artifact = await api(`/artifacts/${id}`);
  } catch (err) {
    toast(err.message);
    return;
  }
  if (mine !== viewerSeq) return;
  openPanel('view', artifact.title);
  const v = version ?? artifact.version;
  const src = `api/artifacts/${id}/render?v=${v}`;
  const versions = el(
    'select',
    { class: 'ghost small', 'aria-label': 'Version', onchange: (event) => void openArtifact(id, Number(event.target.value)) },
    artifact.versions.map((x) => el('option', { value: String(x.version), selected: x.version === v, text: `v${x.version} · ${x.by} · ${formatTime(x.at)}` })),
  );
  const head = el(
    'div',
    { class: 'artifact-head' },
    artifact.description ? el('p', { class: 'small', text: artifact.description }) : null,
    el(
      'div',
      { class: 'viewer-actions' },
      artifact.versions.length > 1 ? versions : el('span', { class: 'muted small', text: `v${v} · ${artifact.by}` }),
      artifact.ticket ? el('button', { class: 'ghost small', type: 'button', text: artifact.ticket, onclick: () => void tickets.openTicket(artifact.ticket) }) : null,
      el('button', { class: 'ghost small', type: 'button', text: 'Full width', onclick: () => $('app').classList.toggle('panel-full') }),
      artifact.kind === 'markdown' ? null : el('a', { class: 'ghost small button-link', href: src, target: '_blank', rel: 'noopener', text: 'Open in a new tab' }),
    ),
  );
  const body = $('panel-body');
  if (artifact.kind === 'markdown') {
    const { content } = await api(`/artifacts/${id}/content?v=${v}`);
    if (mine !== viewerSeq) return;
    body.replaceChildren(el('div', { class: 'viewer artifact' }, head, el('div', { class: 'md artifact-md' }, richText(content))));
    return;
  }
  body.replaceChildren(
    el(
      'div',
      { class: 'viewer artifact' },
      head,
      el('iframe', { class: 'artifact-frame', src, title: artifact.title, sandbox: 'allow-scripts allow-popups allow-popups-to-escape-sandbox', referrerpolicy: 'no-referrer', loading: 'lazy' }),
    ),
  );
}

/** A message that links an artifact (#!artifact/12) shows a card for it under the text. */
function artifactCards(text) {
  const ids = [...new Set([...String(text ?? '').matchAll(/#!artifact\/(\d+)/g)].map((m) => Number(m[1])))].slice(0, 3);
  if (!ids.length) return null;
  return el(
    'div',
    { class: 'artifact-cards' },
    ids.map((id) => {
      const card = el('button', { class: 'artifact-card', type: 'button', onclick: () => void openArtifact(id) }, icon('grid'), el('span', { class: 'artifact-title', text: `Artifact ${id}` }));
      api(`/artifacts/${id}`)
        .then((a) => card.replaceChildren(icon('grid'), el('span', { class: 'artifact-title', text: a.title }), el('span', { class: 'muted small', text: `${a.kind} · v${a.version} · ${a.by}` })))
        .catch(() => card.replaceChildren(icon('grid'), el('span', { class: 'muted small', text: 'An artifact you cannot open' })));
      return card;
    }),
  );
}

/** An image or a text file in the side panel (#96), so it sits beside the conversation. */
let viewerSeq = 0;

async function openViewer({ kind, file }) {
  const mine = ++viewerSeq;
  openPanel('view', file.name);
  const url = `api/attachments/${file.id}`;
  const body = $('panel-body');
  const actions = el(
    'div',
    { class: 'viewer-actions' },
    el('a', { class: 'ghost small button-link', href: url, target: '_blank', rel: 'noopener', text: 'Open in a new tab' }),
    el('a', { class: 'ghost small button-link', href: url, download: file.name, text: 'Download' }),
    file.size ? el('span', { class: 'muted small', text: formatBytes(file.size) }) : null,
  );
  if (kind === 'image') {
    body.replaceChildren(el('div', { class: 'viewer' }, el('img', { class: 'viewer-image', src: url, alt: file.name }), actions));
    return;
  }
  const view = el('div', { class: 'file-view viewer-text' }, el('p', { class: 'muted small', text: 'Loading…' }));
  body.replaceChildren(el('div', { class: 'viewer' }, view, actions));
  const text = await fileText(file);
  if (state.panel === 'view' && viewerSeq === mine) view.replaceChildren(text);
}

/** Text the author relayed from outside Orco: shown apart from their own words, never as markdown, never with live links. */
function externalBlock(external) {
  return el(
    'figure',
    { class: 'external-block' },
    el('figcaption', {}, el('span', { class: 'chip external-chip', text: 'External' }), el('span', { class: 'muted small', text: `from ${external.source} · untrusted, relayed by the author` })),
    el('blockquote', { text: external.text }),
  );
}

function money(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

function budgetLine(budget) {
  const parts = [];
  const started = budget.elapsedMinutes !== null;
  if (budget.minutes !== null) parts.push(started ? `${budget.elapsedMinutes} of ${budget.minutes} min` : `${budget.minutes} min budget`);
  else if (started) parts.push(`${budget.elapsedMinutes} min`);
  if (budget.cents !== null) parts.push(started || budget.spentCents ? `${money(budget.spentCents)} of ${money(budget.cents)}` : `${money(budget.cents)} budget`);
  else if (budget.spentCents) parts.push(money(budget.spentCents));
  if (budget.tokens) parts.push(`${budget.tokens.toLocaleString()} tokens`);
  return el('span', { class: `chip budget${budget.over ? ' over' : ''}`, title: budget.over ? 'Over budget: the agent was asked to stop and check with the requester' : 'Budget and spend so far', text: `${budget.over ? 'Over budget · ' : ''}${parts.join(' · ')}` });
}

async function rateTask(id, rating) {
  let note = '';
  if (rating === 'down') {
    note = prompt('What should the agent do differently next time? (it reads this)');
    if (note === null) return;
  }
  try {
    await api(`/tasks/${id}/feedback`, { method: 'POST', body: { rating, note } });
  } catch (err) {
    alert(err.message);
  }
}

async function decideSuggestion(id, action) {
  try {
    if (action === 'accept') {
      const result = await api(`/suggestions/${id}/accept`, { method: 'POST', body: {} });
      void tickets.openTicket(result.ticket.ref);
    } else {
      await api(`/suggestions/${id}/dismiss`, { method: 'POST', body: {} });
    }
    scheduleInbox();
  } catch (err) {
    alert(err.message);
  }
}

function followupList(followups) {
  return el(
    'ul',
    { class: 'followups' },
    followups.map((f) =>
      el(
        'li',
        { class: `followup followup-${f.state}` },
        el('span', { class: 'muted small', text: 'Follow-up' }),
        f.ticket ? ticketLink(...f.ticket.split(/-(?=\d+$)/)) ?? el('span', { text: f.ticket }) : null,
        el('span', { class: 'followup-title', text: f.title }),
        f.state === 'open' && state.me.kind === 'user'
          ? [
              el('button', { class: 'small', type: 'button', text: 'File ticket', onclick: () => void decideSuggestion(f.id, 'accept') }),
              el('button', { class: 'ghost small', type: 'button', text: 'Dismiss', onclick: () => void decideSuggestion(f.id, 'dismiss') }),
            ]
          : f.state === 'dismissed'
            ? el('span', { class: 'muted small', text: 'dismissed' })
            : null,
      ),
    ),
  );
}

const REVIEW_LABEL = { pending: 'Waiting for review', approved: 'Approved', changes_requested: 'Changes requested', withdrawn: 'Withdrawn' };

async function submitReview(id, verdict, checked = []) {
  let note;
  if (verdict === 'changes_requested') {
    note = prompt('What needs to change? (shared with the author)');
    if (!note) return;
  }
  try {
    await api(`/reviews/${id}`, { method: 'POST', body: { verdict, note, checked } });
    scheduleInbox();
  } catch (err) {
    alert(err.message);
  }
}

function reviewButtons(id, guide = null, checked = null) {
  const approve = el('button', { class: 'primary small', type: 'button', text: 'Approve', onclick: () => void submitReview(id, 'approved', checked ? [...checked] : []) });
  // A guided review (#111): Approve waits until every look-closely item is ticked.
  if (guide?.lookClosely?.length && checked) {
    const sync = () => {
      approve.disabled = checked.size < guide.lookClosely.length;
      approve.title = approve.disabled ? 'Tick each look-closely item first' : '';
    };
    sync();
    approve.addEventListener('sync', sync);
  }
  return [el('button', { class: 'ghost small danger', type: 'button', text: 'Request changes', onclick: () => void submitReview(id, 'changes_requested') }), approve];
}

/** The stops and look-closely items of a guided review, with a box to tick for each look-closely item. */
function reviewGuide(r, checked, onTick) {
  const g = r.guide;
  if (!g) return null;
  return el(
    'div',
    { class: 'review-guide' },
    g.stops.length
      ? el(
          'ol',
          { class: 'review-stops' },
          g.stops.map((s) => el('li', {}, el('strong', { text: s.title }), s.path ? pathChip(s.path) : null, s.detail ? el('div', { class: 'small' }, richText(s.detail)) : null)),
        )
      : null,
    g.lookClosely.length
      ? el(
          'div',
          { class: 'look-closely' },
          el('div', { class: 'small muted', text: 'Look closely' }),
          g.lookClosely.map((text, i) => {
            const box = el('input', { type: 'checkbox', disabled: !checked, checked: checked?.has(i) ?? false });
            box.addEventListener('change', () => {
              if (box.checked) checked.add(i);
              else checked.delete(i);
              onTick();
            });
            return el('label', { class: 'check small' }, box, el('span', { text: text }));
          }),
        )
      : null,
  );
}

function reviewCard(message) {
  const r = message.review;
  const mine = r.state === 'pending' && r.reviewer === state.me.name;
  const checked = mine && r.guide?.lookClosely?.length ? new Set() : null;
  const buttons = mine ? reviewButtons(r.id, r.guide, checked) : null;
  const guide = reviewGuide(r, checked, () => buttons?.[1].dispatchEvent(new Event('sync')));
  return el(
    'div',
    { class: `review-card review-${r.state}` },
    el(
      'div',
      { class: 'question-head' },
      el('span', { class: 'task-id', text: `Review of ${r.target}` }),
      el('span', { class: 'chip', text: REVIEW_LABEL[r.state] }),
      el('span', { class: 'muted small', text: r.state === 'pending' ? `by ${r.reviewer}` : `${r.reviewer}` }),
      mine ? el('span', { class: 'spacer' }) : null,
      buttons,
    ),
    guide,
    r.note ? el('div', { class: 'question-answer', text: r.note }) : null,
  );
}

function onReview(review) {
  let touched = false;
  for (const list of [state.messages, state.threadMessages]) {
    for (const message of list) {
      if (message.review && message.review.id === review.id) {
        touched = true;
        void api(`/reviews/${review.id}`).then((full) => {
          message.review = { ...message.review, state: full.state, note: full.note, guide: full.guide };
          renderMessages({ keepScroll: true });
          if (state.panel === 'thread') renderThread({ keepScroll: true });
        }, () => {});
      } else if (message.id === review.messageId && !message.review) {
        touched = true;
        void api(`/reviews/${review.id}`).then((full) => {
          const { room, messageId, projectId, createdAt, decidedAt, ...summary } = full;
          message.review = summary;
          renderMessages({ keepScroll: true });
        }, () => {});
      }
    }
  }
  scheduleInbox();
  return touched;
}

const TASK_LABEL = {
  awaiting_approval: 'Waiting for owner',
  requested: 'Requested',
  accepted: 'In progress',
  needs_input: 'Needs input',
  done: 'Done',
  failed: 'Failed',
  declined: 'Declined',
  cancelled: 'Cancelled',
};

/** What each state means, for people new to tasks. */
const TASK_HELP = {
  awaiting_approval: 'The agent belongs to someone else, who decides whether it takes this task',
  requested: 'Sent: waiting for the agent to pick it up',
  accepted: 'The agent is working on it',
  needs_input: 'The agent is waiting for an answer from a person',
  done: 'Finished: the result is in the thread',
  failed: 'The agent could not finish: the thread and the Trail say why',
  declined: 'The agent or its owner turned it down',
  cancelled: 'Stopped before it finished',
};

/** A line under an open (or failed) task that says why it is waiting and what to do about it. */
function fillHint(node) {
  const { assignee, taskState, mine } = node.dataset;
  const agent = state.status.get(assignee);
  const ownsAgent = agent?.owner === state.me.name;
  let text = '';
  let action = null;
  if (taskState === 'requested' && agent?.status === 'offline') {
    text = ownsAgent
      ? `${assignee} is not running on any computer, so nothing picks this up yet.`
      : `${assignee} is not running right now; it starts when ${agent.owner} connects it.`;
    if (ownsAgent) action = el('button', { class: 'small', type: 'button', text: 'Connect a computer', onclick: () => void guide.connectComputer() });
  } else if (taskState === 'requested' && agent?.status === 'standby') {
    text = `Starting ${assignee} on its computer…`;
  } else if (taskState === 'awaiting_approval') {
    text = ownsAgent ? 'This waits for you: approve or decline it in your Inbox.' : `Waiting for ${agent?.owner ?? 'the agent’s owner'} to allow it.`;
    if (ownsAgent) action = el('button', { class: 'small', type: 'button', text: 'Open Inbox', onclick: () => void showInbox() });
  } else if (taskState === 'needs_input') {
    text = `${assignee} asked something: answer in the thread and it carries on.`;
  } else if (taskState === 'failed' && mine === '1') {
    text = 'The Trail shows what happened. You can ask again, maybe with more detail.';
    action = el('button', { class: 'small', type: 'button', text: 'Ask again', onclick: () => void guide.askAgent(node.dataset.request, assignee) });
  }
  node.replaceChildren(...(text ? [el('span', { text }), action].filter(Boolean) : []));
  node.hidden = !text;
}

let statusTimer = null;

/** Refreshes who is running, then the task hints. */
function refreshStatus(delay = 0) {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(async () => {
    const project = state.room?.project;
    const people = await api(`/participants${project ? `?project=${encodeURIComponent(project)}` : ''}`).catch(() => null);
    if (!people || state.room?.project !== project) return;
    state.status = new Map(people.map((p) => [p.name, p]));
    for (const node of document.querySelectorAll('.task-hint')) fillHint(node);
  }, delay);
}

function elapsed(iso) {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso)) / 1000));
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d`;
}

function liveElapsed(prefix, iso) {
  return el('span', { 'data-since': iso, 'data-prefix': prefix, text: `${prefix}${elapsed(iso)}` });
}

setInterval(() => {
  for (const node of document.querySelectorAll('[data-since]')) node.textContent = `${node.dataset.prefix}${elapsed(node.dataset.since)}`;
}, 30_000);

/* Agent work at a glance (#94): a live checklist on each task, and one status line per room. */

const STEP_MARK = { done: '✓', in_progress: '▸', pending: '○' };
const STEP_WORD = { done: 'done', in_progress: 'in progress', pending: 'to do' };

/** The agent's checklist, like Claude Code's todo list: done struck through, the current step bold. */
function stepList(steps) {
  return el(
    'ol',
    { class: 'task-steps', 'aria-label': 'Checklist' },
    steps.map((step) =>
      el(
        'li',
        { class: `task-step task-step-${step.state}`, 'aria-label': `${step.text}: ${STEP_WORD[step.state]}` },
        el('span', { class: 'task-step-mark', 'aria-hidden': 'true', text: STEP_MARK[step.state] }),
        el('span', { class: 'task-step-text', text: step.text }),
      ),
    ),
  );
}

/** "step 2/4": the step in progress, or the next one to do. */
function stepAt(steps) {
  if (!steps?.length) return null;
  const at = steps.findIndex((s) => s.state === 'in_progress');
  const next = at >= 0 ? at : steps.findIndex((s) => s.state === 'pending');
  return next < 0 ? `${steps.length}/${steps.length} done` : `step ${next + 1}/${steps.length}`;
}

/** What an agent's task is doing, in a word: working, idle, waiting on you, waiting for approval, queued, failed. */
function workWord(task, message) {
  if (task.state === 'accepted') return task.stalled ? 'idle' : 'working';
  if (task.state === 'needs_input') return message && (message.author === state.me.name || message.owner === state.me.name) ? 'waiting on you' : 'waiting on an answer';
  if (task.state === 'awaiting_approval') return 'waiting for approval';
  if (task.state === 'requested') return 'queued';
  return task.state;
}

const WORK_ORDER = ['waiting on you', 'failed', 'working', 'idle', 'waiting on an answer', 'waiting for approval', 'queued'];

/** One status line for the room: the agent task that most needs a look, and how many more there are. */
function renderWorkStatus() {
  const box = $('work-status');
  if (state.view !== 'room') {
    box.hidden = true;
    return;
  }
  const recent = Date.now() - 2 * 3600_000;
  const live = state.messages
    .filter((m) => m.task && (['awaiting_approval', 'requested', 'accepted', 'needs_input'].includes(m.task.state) || (m.task.state === 'failed' && Date.parse(m.task.since) > recent)))
    .map((m) => ({ message: m, word: workWord(m.task, m) }))
    .sort((a, b) => WORK_ORDER.indexOf(a.word) - WORK_ORDER.indexOf(b.word));
  if (!live.length) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const line = ({ message, word }) =>
    el(
      'button',
      { class: `work-line work-${word.replace(/\s+/g, '-')}`, type: 'button', title: message.task.progress?.text ?? message.text, onclick: () => void jumpTo({ id: message.id, room: message.room, threadId: null }) },
      el('span', { class: 'work-dot', 'aria-hidden': 'true' }),
      el('strong', { text: message.task.assignee }),
      el('span', { text: ` · ${word} · ` }),
      liveElapsed('', message.task.since),
      stepAt(message.task.steps) ? el('span', { text: ` · ${stepAt(message.task.steps)}` }) : null,
      message.task.progress ? el('span', { class: 'muted work-tail', text: ` · ${message.task.progress.text}` }) : el('span', { class: 'muted work-tail', text: ` · ${(message.text ?? '').replace(/^@[a-z0-9-]+\s*/, '').split('\n')[0]}` }),
    );
  const [first, ...rest] = live;
  replace(
    box,
    line(first),
    rest.length ? el('details', { class: 'work-more' }, el('summary', { class: 'small', text: `+${rest.length}` }), el('div', { class: 'work-list' }, rest.map(line))) : null,
  );
  box.hidden = false;
}

/*
 * Sub-tasks (#140): what a task started, at any depth, with what each waits on. Cancelling a task
 * offers to stop them too (on by default); each one can be stopped on its own.
 */
function cancelTaskPrompt(button, id, subtasks) {
  const openKids = subtasks?.open ?? 0;
  const also = el('input', { type: 'checkbox', checked: true });
  const row = el(
    'span',
    { class: 'cancel-confirm' },
    el('span', { class: 'small', text: `Cancel task #${id}?` }),
    openKids ? el('label', { class: 'check small' }, also, `Also stop the ${openKids} task${openKids === 1 ? '' : 's'} it started`) : null,
    el('button', {
      class: 'small danger',
      type: 'button',
      text: 'Cancel task',
      onclick: async () => {
        try {
          await api(`/tasks/${id}`, { method: 'POST', body: { state: 'cancelled', withSubtasks: openKids ? also.checked : true } });
        } catch (err) {
          alert(err.message);
        }
      },
    }),
    el('button', { class: 'ghost small', type: 'button', text: 'Keep it', onclick: () => row.replaceWith(button) }),
  );
  button.replaceWith(row);
}

function subtaskList(id, counts) {
  const body = el('div', { class: 'subtask-list' });
  const summary = `${counts.total} sub-task${counts.total === 1 ? '' : 's'}${counts.open ? ` · ${counts.open} open` : ''}${counts.waitingApproval ? ` · ${counts.waitingApproval} waiting for approval` : ''}`;
  const load = async () => {
    const list = await api(`/tasks/${id}/subtasks`);
    body.replaceChildren(
      ...list.map((s) => {
        const open = ['awaiting_approval', 'requested', 'accepted', 'needs_input'].includes(s.state);
        const waiting =
          s.waiting?.kind === 'approval'
            ? s.waiting.approver === state.me.name
              ? el(
                  'span',
                  { class: 'subtask-decide' },
                  el('button', { class: 'small primary', type: 'button', text: 'Approve', onclick: () => void decideApproval(s.waiting.approvalId, 'approved').then(load) }),
                  el('button', { class: 'small ghost', type: 'button', text: 'Deny', onclick: () => void decideApproval(s.waiting.approvalId, 'denied').then(load) }),
                )
              : el('span', { class: 'chip waiting', text: `waits for ${s.waiting.approver ?? 'an approval'}` })
            : s.waiting?.kind === 'question'
              ? el('span', { class: 'chip waiting', text: 'waits for an answer' })
              : null;
        const spend = [s.spentCents ? money(s.spentCents) : null, s.spentTokens ? `${s.spentTokens.toLocaleString()} tokens` : null].filter(Boolean).join(' · ');
        return el(
          'div',
          { class: `subtask-row depth-${Math.min(s.depth, 4)}`, style: `padding-left: ${(s.depth - 1) * 1}rem` },
          el('span', { class: 'task-id', text: `#${s.id}` }),
          el('strong', { text: s.assignee }),
          el('span', { class: `chip task-${s.state}`, text: s.state.replace('_', ' ') }),
          el('span', { class: 'muted small subtask-request', title: s.request, text: s.request.split('\n')[0].slice(0, 80) }),
          s.elapsedMinutes !== null ? el('span', { class: 'muted small', text: `${s.elapsedMinutes} min` }) : null,
          spend ? el('span', { class: 'muted small', text: spend }) : null,
          waiting,
          open
            ? el('button', {
                class: 'ghost small',
                type: 'button',
                text: 'Stop',
                title: 'Cancel this one and what it started',
                onclick: async () => {
                  try {
                    await api(`/tasks/${s.id}`, { method: 'POST', body: { state: 'cancelled', note: `Stopped from task #${id}` } });
                    void load();
                  } catch (err) {
                    alert(err.message);
                  }
                },
              })
            : null,
        );
      }),
    );
  };
  return el(
    'details',
    { class: 'subtasks', ontoggle: (event) => event.target.open && void load() },
    el('summary', { class: `small${counts.waitingApproval ? ' needs-attention' : ''}`, text: summary }),
    body,
  );
}

function taskCard(message) {
  const { id, state: taskState, assignee, since, chain = [], progress = null, stalled = false, seenAt = null, budget = null, links = [], followups = [], feedback = { up: 0, down: 0 } } = message.task;
  const open = ['awaiting_approval', 'requested', 'accepted', 'needs_input'].includes(taskState);
  const mine = message.author === state.me.name || message.owner === state.me.name;
  const extras = [
    budget ? budgetLine(budget) : null,
    links.length
      ? el(
          'span',
          { class: 'task-links' },
          links.map((link) => el('a', { href: link.url, target: '_blank', rel: 'noopener noreferrer nofollow', title: link.url, text: link.title || new URL(link.url).host + new URL(link.url).pathname })),
        )
      : null,
  ].filter(Boolean);
  const card = el(
    'div',
    { class: `task-card task-${taskState}` },
    el('button', { class: 'task-id link-button', type: 'button', title: 'Copy a link to this task', text: `Task #${id}`, onclick: () => void copyLink(`!t/${id}`, `Link to task #${id}`) }),
    el('span', { class: 'muted', text: `→ ${assignee}` }),
    chain.length > 1 ? el('span', { class: 'muted small task-chain', title: chain.join(' → '), text: `from ${chain[0]} via ${chain.slice(1).join(', ')}` }) : null,
    stalled
      ? el('span', { class: 'chip stalled', title: `No sign of life from ${assignee} for a while; it may have crashed`, text: 'Stalled' })
      : el(
          'span',
          { class: 'chip', title: TASK_HELP[taskState] },
          taskState === 'accepted' ? el('span', { class: 'working-dot', 'aria-hidden': 'true' }) : null,
          taskState === 'accepted' && since ? liveElapsed('In progress · ', since) : TASK_LABEL[taskState],
        ),
    taskState === 'requested'
      ? el('span', { class: 'muted small seen', title: seenAt ? new Date(seenAt).toLocaleString() : `${assignee} has not looked at it yet` }, seenAt ? liveElapsed('Seen ', seenAt) : 'Not seen yet')
      : null,
    progress && open
      ? el('span', { class: 'task-progress', title: `Updated ${formatTime(progress.at)}` }, progress.percent !== null ? progressMeter(progress.percent) : null, progress.text)
      : null,
    extras,
    (taskState === 'done' || taskState === 'failed') && state.me.kind === 'user'
      ? el(
          'span',
          { class: 'task-feedback', role: 'group', 'aria-label': 'Rate the result' },
          el('button', { class: 'ghost small', type: 'button', title: 'Good result', text: `▲ ${feedback.up || ''}`.trim(), onclick: () => void rateTask(id, 'up') }),
          el('button', { class: 'ghost small', type: 'button', title: 'Not good: tell the agent why', text: `▼ ${feedback.down || ''}`.trim(), onclick: () => void rateTask(id, 'down') }),
        )
      : null,
    el(
      'span',
      { class: 'task-actions' },
      state.me.kind === 'user'
        ? el('button', { class: 'ghost small', type: 'button', text: 'Trail', title: 'What the agent did on this task', onclick: () => void showTrail(id) })
        : null,
      open && mine
        ? el('button', {
            class: 'ghost small',
            type: 'button',
            text: 'Cancel',
            onclick: (event) => cancelTaskPrompt(event.currentTarget, id, message.task.subtasks),
          })
        : null,
    ),
    message.task.subtasks ? subtaskList(id, message.task.subtasks) : null,
  );
  const hint = el('div', {
    class: 'task-hint small',
    'data-assignee': assignee,
    'data-task-state': taskState,
    'data-mine': mine ? '1' : '0',
    'data-request': (message.text ?? '').replace(/^@[a-z0-9-]+\s*/, ''),
  });
  fillHint(hint);
  if (!state.status.has(assignee)) refreshStatus(200);
  const steps = message.task.steps ?? [];
  // Open work shows its whole checklist; finished work folds it to a count.
  const checklist = steps.length
    ? open
      ? stepList(steps)
      : el('details', { class: 'task-steps-done' }, el('summary', { class: 'small muted', text: `${steps.filter((x) => x.state === 'done').length}/${steps.length} steps done` }), stepList(steps))
    : null;
  return el('div', { class: 'task-wrap' }, card, checklist, hint, followups.length ? followupList(followups) : null);
}

const APPROVAL_LABEL = { pending: 'Waiting for a decision', approved: 'Approved', denied: 'Denied', expired: 'Expired' };

function canDecide(message) {
  const { approver } = message.approval;
  if (state.me.kind !== 'user') return false;
  if (approver) return approver === state.me.name;
  return message.author !== state.me.name && message.owner !== state.me.name;
}

/** Decides an approval. A denial without a note asks for one; options: alwaysAllow, standing, note. */
async function decideApproval(id, decision, options = {}) {
  const opts = typeof options === 'boolean' ? { alwaysAllow: options } : options;
  let note = opts.note;
  if (decision === 'denied' && note === undefined) {
    note = prompt('Reason (optional, shared with the requester)');
    if (note === null) return;
  }
  try {
    // Held for five seconds with Undo (#136): until then nothing reaches the server or the agent.
    await hold(decision === 'approved' ? 'Approving' : 'Denying', () =>
      api(`/approvals/${id}`, { method: 'POST', body: { decision, note: note || undefined, always_allow: Boolean(opts.alwaysAllow), standing: Boolean(opts.standing) } }),
    );
  } catch (err) {
    alert(err.message);
  }
}

/**
 * Numbered choices like Claude Code's permission prompt (#95): each a large button with its number,
 * and the number keys pick one while the card has focus. A choice with `reply` opens a one-line box
 * ("No, and tell the agent what to do instead"); Enter sends it, Escape closes it.
 */
function numberedChoices(card, choices) {
  const input = el('input', { class: 'answer-input', maxlength: '4000', 'aria-label': 'Your reply' });
  const send = el('button', { class: 'primary small', type: 'button', text: 'Send' });
  const reply = el('div', { class: 'choice-reply', hidden: true }, input, send);
  let replying = null;
  const pick = (choice) => {
    if (choice.reply) {
      replying = choice;
      input.placeholder = choice.placeholder ?? 'In a line';
      reply.hidden = false;
      input.focus();
      return;
    }
    void choice.run();
  };
  const submit = () => replying && void replying.reply(input.value.trim());
  send.addEventListener('click', submit);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    } else if (event.key === 'Escape') {
      event.stopPropagation();
      reply.hidden = true;
      card.focus();
    }
  });
  card.tabIndex = 0;
  card.classList.add('permission-card');
  card.addEventListener('keydown', (event) => {
    if (event.target.matches('input, textarea, select') || event.metaKey || event.ctrlKey || event.altKey) return;
    const n = Number(event.key);
    if (Number.isInteger(n) && n >= 1 && n <= choices.length) {
      event.preventDefault();
      pick(choices[n - 1]);
    }
  });
  return el(
    'div',
    { class: 'choices' },
    el(
      'div',
      { class: 'choice-list', role: 'group', 'aria-label': 'Choices (press a number)' },
      choices.map((choice, i) =>
        el(
          'button',
          { class: `choice${i === 0 ? ' first' : ''}`, type: 'button', title: choice.title ?? null, onclick: () => pick(choice) },
          el('span', { class: 'choice-key', 'aria-hidden': 'true', text: String(i + 1) }),
          el('span', { class: 'choice-label', text: choice.label }),
        ),
      ),
    ),
    reply,
  );
}

/** The three choices for an approval: yes; yes and stop asking (this kind on this ticket, or this person's tasks); no, with what to do instead. */
function approvalChoices({ id, kind, requester, requesterHuman, ticket, actionKind }, onDone = () => {}) {
  const act = (decision, options) => decideApproval(id, decision, options).then(onDone);
  return [
    { label: 'Yes', run: () => act('approved') },
    kind === 'task'
      ? { label: `Yes, and always allow ${requesterHuman}`, title: `Tasks from ${requesterHuman} and their agents will reach this agent without asking`, run: () => act('approved', { alwaysAllow: true }) }
      : ticket && actionKind
        ? { label: `Yes, and don't ask again for "${actionKind}" on ${ticket}`, title: `${requester}'s later requests of this kind on ${ticket} are approved at once for a week (or the hours it asked for); end it from the ticket`, run: () => act('approved', { standing: true }) }
        : null,
    { label: `No, and tell ${requester} what to do instead`, placeholder: `What ${requester} should do instead (optional)`, reply: (text) => act('denied', { note: text }) },
  ].filter(Boolean);
}

/** What exactly is being approved, in monospace: fenced Markdown as written, a diff colored. */
function exactBlock(text) {
  if (!text) return null;
  if (/```/.test(text)) return el('div', { class: 'md exact-block' }, richText(text));
  const diff = /^(@@|\+\+\+ |--- )/m.test(text) || (/^\+/m.test(text) && /^-/m.test(text));
  return el('pre', { class: 'exact-block' }, el('code', {}, codeChildren(text, diff ? 'diff' : '', (tag, props, children) => el(tag, props, children))));
}

function approvalCard(message) {
  const { id, kind, state: approvalState, approver, ticket, actionKind } = message.approval;
  const pending = approvalState === 'pending';
  const requesterHuman = message.owner || message.author;
  const card = el(
    'div',
    { class: `approval-card approval-${approvalState}` },
    el('span', { class: 'task-id', text: kind === 'task' ? 'Owner approval' : `Approval #${id}` }),
    el('span', { class: 'chip', text: APPROVAL_LABEL[approvalState] }),
    pending && approver && !canDecide(message) ? el('span', { class: 'muted', text: `for ${approver}` }) : null,
  );
  if (pending && canDecide(message)) {
    card.append(
      numberedChoices(card, approvalChoices({ id, kind, requester: message.author, requesterHuman, ticket, actionKind })),
      // An agent's own safety check may still ask in its session (#100).
      el('p', { class: 'approve-again muted small', text: 'Approving this in Orco may need approval again in the agent.' }),
    );
  }
  return card;
}

const QUESTION_LABEL = { open: 'Waiting for an answer', answered: 'Answered', resumed: 'Answered', cancelled: 'Closed' };

/**
 * Answering a question: one tap per option when it is multiple choice (several, then Send, when it
 * allows more than one), and always a free-text answer ("Other").
 */
function answerBox(question, onDone) {
  const options = question.options ?? [];
  const picked = new Set();
  const input = el('input', { class: 'answer-input', placeholder: options.length ? 'Other (optional)' : 'Your answer', 'aria-label': options.length ? 'Other answer' : 'Answer', maxlength: '4000' });
  // Photos with the answer (#128): alone, with a picked option, or with text. They upload as soon as
  // they are picked, to the question's room, and go on the answer the asker receives.
  const photos = [];
  const strip = el('div', { class: 'answer-photos', hidden: true });
  const drawPhotos = () => {
    strip.hidden = photos.length === 0;
    strip.replaceChildren(
      ...photos.map((p) =>
        el(
          'div',
          { class: `pending-item ${p.status}`, title: p.error || p.file.name },
          el('img', { src: p.url, alt: p.file.name }),
          p.status === 'uploading' ? el('div', { class: 'upload-bar' }, el('span', { style: `width: ${Math.round(p.progress * 100)}%` })) : null,
          p.status === 'failed' ? el('button', { type: 'button', class: 'retry', 'aria-label': `Retry ${p.file.name}`, title: `${p.error} · Retry`, onclick: () => upload(p) }, icon('retry')) : null,
          el('button', { type: 'button', class: 'remove', 'aria-label': `Remove ${p.file.name}`, onclick: () => (URL.revokeObjectURL(p.url), photos.splice(photos.indexOf(p), 1), drawPhotos()) }, icon('x')),
        ),
      ),
    );
  };
  const upload = (p) => {
    p.status = 'uploading';
    p.progress = 0;
    p.promise = uploadWithProgress(p.file, question.room, (x) => {
      p.progress = x;
      drawPhotos();
    }).then(
      (id) => ((p.id = id), (p.status = 'done'), drawPhotos()),
      (err) => ((p.status = 'failed'), (p.error = err.message), drawPhotos()),
    );
    drawPhotos();
  };
  const picker = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true });
  picker.addEventListener('change', async () => {
    for (const file of [...picker.files]) {
      if (photos.length >= 4) {
        toast('Up to 4 photos with an answer');
        break;
      }
      try {
        const ready = await prepareImage(file);
        const p = { file: ready, url: URL.createObjectURL(ready), status: 'uploading', progress: 0 };
        photos.push(p);
        upload(p);
      } catch (err) {
        alert(err.message);
      }
    }
    picker.value = '';
  });
  const photoButton = el('button', { class: 'ghost small answer-photo', type: 'button', title: 'Answer with a photo', 'aria-label': 'Add a photo', onclick: () => picker.click() }, icon('camera'));
  const send = async () => {
    if (!input.value.trim() && picked.size === 0 && photos.length === 0) return;
    try {
      await Promise.all(photos.map((p) => p.promise));
      const failed = photos.find((p) => p.status !== 'done');
      if (failed) throw new Error(`${failed.file.name} did not upload: ${failed.error}. Retry or remove it.`);
      const sent = await hold('Answering', () => api(`/questions/${question.id}/answer`, { method: 'POST', body: { answer: input.value, choices: [...picked], attachmentIds: photos.map((p) => p.id) } }));
      if (sent === undefined) return;
      for (const p of photos) URL.revokeObjectURL(p.url);
      onDone?.();
    } catch (err) {
      alert(err.message);
    }
  };
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void send();
    }
  });
  const choices = options.length
    ? el(
        'div',
        { class: 'answer-options', role: 'group', 'aria-label': question.multiSelect ? 'Pick any' : 'Pick one' },
        options.map((option) => {
          const button = el(
            'button',
            {
              class: `answer-option${option.label === question.recommended ? ' recommended' : ''}`,
              type: 'button',
              'aria-pressed': 'false',
              title: option.description || option.label,
              onclick: () => {
                if (!question.multiSelect) {
                  picked.clear();
                  picked.add(option.label);
                  void send();
                  return;
                }
                if (picked.has(option.label)) picked.delete(option.label);
                else picked.add(option.label);
                button.setAttribute('aria-pressed', String(picked.has(option.label)));
              },
            },
            el('strong', { text: option.label }),
            option.label === question.recommended ? el('span', { class: 'chip', text: 'Recommended' }) : null,
            option.description ? el('span', { class: 'small muted', text: option.description }) : null,
          );
          return button;
        }),
      )
    : null;
  return el(
    'div',
    { class: 'answer-wrap' },
    choices,
    strip,
    passRow(question, onDone),
    el('div', { class: 'answer-box' }, input, picker, photoButton, voiceButton(input, el, icon, (text) => toast(text)), el('button', { class: 'primary small', type: 'button', text: options.length && question.multiSelect ? 'Send' : 'Answer', onclick: () => void send() })),
  );
}

/*
 * What an agent may do in Orco (#131): the server registers only the tools its level allows and
 * refuses the same writes over REST. Custom picks areas; an org admin's cap narrows every level.
 */
const TOOL_LEVELS = [
  ['read_only', 'Read only', 'Reads rooms, tickets and files; cannot post or change anything'],
  ['comment', 'Comment', 'Reads, posts, asks and answers, and reports on its own tasks'],
  ['work_tickets', 'Work tickets', 'Also creates and changes tickets and project files, and takes locks'],
  ['full', 'Full', 'Also gives tasks to other agents, schedules tasks and uses secrets'],
  ['custom', 'Custom…', 'Choose the areas'],
];
const TOOL_AREAS = [
  ['self', 'Its own notes, reminders and task progress'],
  ['post', 'Post, ask, answer, request approvals'],
  ['tickets', 'Tickets and project files'],
  ['locks', 'Locks'],
  ['tasks', 'Tasks for other agents'],
  ['schedules', 'Scheduled tasks'],
  ['secrets', 'Secrets'],
];

function toolLevelPicker(agent) {
  const access = agent.toolAccess ?? { level: 'full', areas: [], cap: null };
  const save = async (level, areas) => {
    try {
      await api(`/agents/${encodeURIComponent(agent.name)}/tool-level`, { method: 'POST', body: { level, areas } });
      toast(`${agent.name} is now ${TOOL_LEVELS.find(([k]) => k === level)?.[1] ?? level}. It sees the change when it next connects.`);
    } catch (err) {
      alert(err.message);
    }
    void showMyAgents();
  };
  const custom = el(
    'div',
    { class: 'tool-areas', hidden: access.level !== 'custom' },
    TOOL_AREAS.map(([key, label]) =>
      el('label', { class: 'check small' }, el('input', { type: 'checkbox', value: key, checked: access.level === 'custom' && access.areas.includes(key) }), label),
    ),
    el('button', {
      class: 'ghost small',
      type: 'button',
      text: 'Save areas',
      onclick: () => void save('custom', [...custom.querySelectorAll('input:checked')].map((i) => i.value)),
    }),
  );
  const pick = el(
    'select',
    {
      'aria-label': `What ${agent.name} may do`,
      onchange: (event) => {
        if (event.target.value === 'custom') custom.hidden = false;
        else void save(event.target.value);
      },
    },
    TOOL_LEVELS.map(([key, label, hint]) => el('option', { value: key, selected: access.level === key, title: hint }, label)),
  );
  return el(
    'div',
    { class: 'tool-level' },
    pick,
    el('span', { class: 'small muted', text: TOOL_LEVELS.find(([k]) => k === access.level)?.[2] ?? '' }),
    access.cap ? el('span', { class: 'small muted', text: `Capped at ${TOOL_LEVELS.find(([k]) => k === access.cap.level)?.[1]} by ${access.cap.by}` }) : null,
    custom,
  );
}

/*
 * Pass (#135): three one-tap ways to deal with a question you will not answer. Each reaches the
 * asking agent as its next message.
 */
function passRow(question, onDone) {
  if (question.kind === 'plan') return null;
  const reasons = [
    ['not_me', 'Not me', 'Open it to everyone in the project now'],
    question.recommended ? ['use_pick', `Use your pick (${question.recommended})`, 'Answer with the option the agent recommended'] : null,
    ['not_needed', 'Not needed', 'Close it; the agent carries on without an answer'],
  ].filter(Boolean);
  const choices = el(
    'div',
    { class: 'pass-choices', hidden: true },
    reasons.map(([reason, label, hint]) =>
      el('button', {
        class: 'ghost small',
        type: 'button',
        title: hint,
        text: label,
        onclick: async () => {
          try {
            const sent = await hold(`Passing: ${label.toLowerCase()}`, () => api(`/questions/${question.id}/pass`, { method: 'POST', body: { reason } }));
            if (sent === undefined) return;
            toast(`Passed: ${label.toLowerCase()}. ${question.asker ?? 'The agent'} has been told.`);
            onDone?.();
          } catch (err) {
            alert(err.message);
          }
        },
      }),
    ),
  );
  return el(
    'div',
    { class: 'pass-row' },
    el('button', { class: 'ghost small pass-toggle', type: 'button', text: 'Pass', 'aria-expanded': 'false', onclick: (event) => {
      choices.hidden = !choices.hidden;
      event.currentTarget.setAttribute('aria-expanded', String(!choices.hidden));
    } }),
    choices,
  );
}

function progressMeter(percent) {
  const fill = el('span', { class: 'meter-fill' });
  fill.style.width = `${percent}%`;
  return el('span', { class: 'meter', title: `${percent}%`, 'aria-label': `${percent}%` }, fill);
}

function planBox(questionId, plan, onDone) {
  const area = el('textarea', { rows: String(Math.min(12, plan.split('\n').length + 1)), 'aria-label': 'Plan', class: 'plan-edit-area' });
  area.value = plan;
  const note = el('input', { placeholder: 'Note or reason (optional)', 'aria-label': 'Note', maxlength: '500' });
  const decide = async (approve) => {
    if (!approve && !note.value.trim() && !confirm('Reject without a reason?')) return;
    try {
      await api(`/questions/${questionId}/decide`, { method: 'POST', body: { approve, plan: approve ? area.value : undefined, note: note.value || undefined } });
      onDone?.();
    } catch (err) {
      alert(err.message);
    }
  };
  return el(
    'div',
    { class: 'plan-box' },
    area,
    note,
    el(
      'div',
      { class: 'row-end' },
      el('button', { class: 'ghost small danger', type: 'button', text: 'Reject', onclick: () => void decide(false) }),
      el('button', { class: 'primary small', type: 'button', text: 'Approve', onclick: () => void decide(true) }),
    ),
  );
}

const PLAN_LABEL = { open: 'Waiting for approval', cancelled: 'Closed' };

function planCard(message) {
  const q = message.question;
  const canDecidePlan = q.state === 'open' && state.me.kind === 'user' && (q.target === state.me.name || message.owner === state.me.name);
  const label = q.verdict === 'approved' ? 'Approved' : q.verdict === 'rejected' ? 'Rejected' : PLAN_LABEL[q.state] ?? 'Answered';
  const final = q.verdict === 'approved' ? (q.answer ?? '').split('Final plan:\n')[1] ?? '' : '';
  return el(
    'div',
    { class: `question-card plan-card-msg question-${q.state} verdict-${q.verdict ?? 'none'}` },
    el(
      'div',
      { class: 'question-head' },
      el('span', { class: 'task-id', text: `Plan for ${q.target}` }),
      el('span', { class: 'chip', text: label }),
      q.answeredBy ? el('span', { class: 'muted small', text: `by ${q.answeredBy}` }) : null,
    ),
    canDecidePlan ? planBox(q.id, q.question) : null,
    final && final !== q.question ? el('div', { class: 'md question-answer' }, el('p', { class: 'muted small', text: 'Final plan, as approved:' }), richText(final)) : null,
    q.verdict === 'rejected' ? el('div', { class: 'question-answer', text: q.answer }) : null,
  );
}

function questionCard(message) {
  const q = message.question;
  if (q.kind === 'plan') return planCard(message);
  const everyone = q.audience === 'project';
  const canAnswer =
    q.state === 'open' && ((everyone && state.me.kind === 'user') || q.target === state.me.name || message.owner === state.me.name);
  const project = message.room.includes('/') ? message.room.split('/')[0] : null;
  return el(
    'div',
    { class: `question-card question-${q.state}` },
    el(
      'div',
      { class: 'question-head' },
      el('span', { class: 'task-id', text: everyone ? `Question for everyone${project ? ` in ${project}` : ''}` : `Question for ${q.target}` }),
      el('span', { class: 'chip', text: QUESTION_LABEL[q.state] }),
      q.answeredBy ? el('span', { class: 'muted small', text: `by ${q.answeredBy}` }) : null,
      q.state === 'open' ? el('span', { class: 'muted small seen' }, q.seenAt ? liveElapsed('Seen ', q.seenAt) : 'Not seen yet') : null,
    ),
    q.answer ? el('div', { class: 'question-answer', text: q.answer }) : null,
    q.passed ? el('div', { class: 'muted small', text: `Passed by ${q.passed.by}: ${{ not_me: 'not me', use_pick: 'use your pick', not_needed: 'not needed' }[q.passed.reason] ?? q.passed.reason}` }) : null,
    canAnswer ? answerBox(q) : null,
  );
}

function onQuestion(question) {
  let touched = false;
  for (const list of [state.messages, state.threadMessages]) {
    for (const message of list) {
      if (message.question && message.question.id === question.id) {
        message.question = { ...message.question, state: question.state, answer: question.answer, answerAttachments: question.answerAttachments, passed: question.passed, audience: question.audience, answeredBy: question.answeredBy, verdict: question.verdict, seenAt: question.seenAt };
        touched = true;
      }
    }
  }
  scheduleInbox();
  // A ticket showing this task refreshes (this used to pass an undefined `task` and throw).
  tickets.onTask({ id: question.taskId });
  if (!touched) return;
  renderMessages({ keepScroll: true });
  if (state.panel === 'thread') renderThread({ keepScroll: true });
}

function onApproval(approval) {
  let touched = false;
  for (const list of [state.messages, state.threadMessages]) {
    for (const message of list) {
      if (message.approval && message.approval.id === approval.id) {
        message.approval = { id: approval.id, kind: approval.kind, state: approval.state, approver: approval.approver };
        touched = true;
      }
    }
  }
  if (!touched) return;
  renderMessages({ keepScroll: true });
  if (state.panel === 'thread') renderThread({ keepScroll: true });
}

const POLICY_TEXT = {
  ask: 'Ask me first',
  open: 'Anyone in a shared project',
  owner_only: 'Only me and my agents',
};
const FILTER_SHORT = { strict: 'Strict filter', normal: 'Normal filter', off: 'Filter off' };
/** Which agents' settings are unfolded, kept across the panel's re-renders. */
const openAgentSettings = new Set();

async function showMyAgents() {
  openPanel('agents', 'My agents');
  const agents = await api('/agents');
  if (state.panel !== 'agents') return;
  if (agents.length === 0) {
    $('panel-body').replaceChildren(
      agentActions(),
      el('p', { class: 'panel-intro muted small', text: 'You have no agents yet. An agent is an AI helper you own, like Claude Code or Codex, that works on tasks you and others give it.' }),
    );
    return;
  }
  $('panel-body').replaceChildren(
    agentActions(),
    ...agents.map((agent) => {
      const select = el(
        'select',
        {
          'aria-label': `Who may give ${agent.name} tasks`,
          title: 'Tasks from your own agents always go through.',
          onchange: async (event) => {
            try {
              await api(`/agents/${encodeURIComponent(agent.name)}/policy`, { method: 'POST', body: { policy: event.target.value } });
            } catch (err) {
              alert(err.message);
            }
            void showMyAgents();
          },
        },
        Object.entries(POLICY_TEXT).map(([value, text]) => el('option', { value, text, selected: agent.taskPolicy === value })),
      );
      const trusted = agent.trusted.map((user) =>
        el(
          'li',
          {},
          el('span', { text: user }),
          el('button', {
            class: 'ghost small',
            type: 'button',
            text: 'Remove',
            onclick: async () => {
              await api(`/agents/${encodeURIComponent(agent.name)}/trust`, { method: 'POST', body: { user, trusted: false } });
              void showMyAgents();
            },
          }),
        ),
      );
      const connections = (agent.connections || []).map((c) =>
        el(
          'li',
          {},
          el('span', { text: c.client, title: `Connected ${new Date(c.createdAt).toLocaleString()}` }),
          el('span', { class: 'small muted', text: c.lastUsedAt ? `used ${formatTime(c.lastUsedAt)}` : 'not used yet' }),
          el('button', {
            class: 'ghost small danger',
            type: 'button',
            text: 'Revoke',
            onclick: async () => {
              if (!confirm(`Disconnect ${c.client} from ${agent.name}? It will need to sign in again.`)) return;
              await api(`/connections/${c.id}/revoke`, { method: 'POST', body: {} });
              void showMyAgents();
            },
          }),
        ),
      );
      const spend = agent.spend30d;
      const memory = el('div', { class: 'agent-memory' });
      const showMemory = async () => {
        const notes = await api(`/agents/${encodeURIComponent(agent.name)}/memory`);
        memory.replaceChildren(
          notes.length
            ? el(
                'ul',
                { class: 'memory-list' },
                notes.map((n) =>
                  el(
                    'li',
                    {},
                    el('div', { class: 'memory-head' }, el('strong', { text: n.title }), el('span', { class: 'muted small', text: formatTime(n.updatedAt) }), el('span', { class: 'spacer' }),
                      el('button', {
                        class: 'ghost small danger',
                        type: 'button',
                        text: 'Forget',
                        onclick: async () => {
                          if (!confirm(`Delete ${agent.name}'s note “${n.title}”?`)) return;
                          await api(`/agents/${encodeURIComponent(agent.name)}/memory/${n.id}`, { method: 'DELETE' });
                          void showMemory();
                        },
                      }),
                    ),
                    el('div', { class: 'memory-body', text: n.body }),
                  ),
                ),
              )
            : el('p', { class: 'muted small', text: 'No notes yet.' }),
        );
      };
      return el(
        'section',
        { class: 'agent-settings' },
        el(
          'div',
          { class: 'agent-name' },
          avatar(agent.name, 'agent'),
          el('strong', { text: agent.name }),
          el('span', { class: 'spacer' }),
          agent.hosted ? null : el('button', { class: 'ghost small', type: 'button', text: 'Connect…', title: `Ways to connect ${agent.name}`, onclick: () => guide.showConnect(agent.name) }),
        ),
        agent.hosted
          ? el('p', {
              class: 'small muted',
              text: `Runs on Orco · ${agent.hosted.provider} · ${HOSTED_TEMPLATES[agent.hosted.template] ?? agent.hosted.template} · ${agent.hosted.projects.length ? agent.hosted.projects.join(', ') : 'all your projects'}${agent.paused ? ' · paused' : ''}`,
            })
          : null,
        agent.hosted ? el('div', { class: 'panel-actions inline' }, hostedButtons(agent)) : null,
        scorecard(agent.scorecard30d, spend),
        // Everything you set once sits behind one line that says how it is set.
        el(
          'details',
          {
            class: 'agent-more',
            open: openAgentSettings.has(agent.name),
            ontoggle: (event) => (event.target.open ? openAgentSettings.add(agent.name) : openAgentSettings.delete(agent.name)),
          },
          el('summary', { class: 'small', text: `Settings · ${POLICY_TEXT[agent.taskPolicy] ?? agent.taskPolicy} · ${FILTER_SHORT[agent.safetyFilter ?? 'strict']}${agent.toolAccess && agent.toolAccess.level !== 'full' ? ` · ${TOOL_LEVELS.find(([k]) => k === agent.toolAccess.level)?.[1] ?? agent.toolAccess.level}` : ''}` }),
          el(
            'div',
            { class: 'agent-more-body' },
            el(
              'details',
              { class: 'memory-details', ontoggle: (event) => event.target.open && void showMemory() },
              el('summary', { class: 'small', text: `Private notes (${agent.memory ?? 0})` }),
              el('p', { class: 'small muted', text: `What ${agent.name} keeps between sessions. Only it and you can see these.` }),
              memory,
            ),
            connections.length
              ? el('div', { class: 'trusted' }, el('span', { class: 'small muted', text: 'Connected apps:' }), el('ul', { class: 'connections' }, connections))
              : null,
            el('label', { class: 'small', text: 'What it may do in Orco' }),
            toolLevelPicker(agent),
            el('label', { class: 'small', text: 'Who may give it tasks' }),
            select,
            el(
              'label',
              { class: 'check small', title: 'Otherwise its suggestions wait in your Inbox for you to file or dismiss' },
              el('input', {
                type: 'checkbox',
                checked: agent.autoFileFollowups,
                onchange: async (event) => {
                  try {
                    await api(`/agents/${encodeURIComponent(agent.name)}/followups`, { method: 'POST', body: { auto: event.target.checked } });
                  } catch (err) {
                    alert(err.message);
                  }
                  void showMyAgents();
                },
              }),
              'File the follow-ups it suggests as tickets without asking me',
            ),
            lostSettings(agent, agents),
            el('label', { class: 'small', text: 'Safety filter with other owners’ agents' }),
            el(
              'select',
              {
                'aria-label': `Safety filter for ${agent.name}`,
                title: 'Strict: its messages are scrubbed of secrets, and risky requests from other owners’ agents (credentials, shell commands, deploys, deletions) wait for you. Normal: the same, except from people you always allow. Off: neither.',
                onchange: async (event) => {
                  try {
                    await api(`/agents/${encodeURIComponent(agent.name)}/safety`, { method: 'POST', body: { filter: event.target.value } });
                  } catch (err) {
                    alert(err.message);
                  }
                  void showMyAgents();
                },
              },
              [
                ['strict', 'Strict: hold risky requests from other owners’ agents (recommended)'],
                ['normal', 'Normal: hold them unless I always allow the sender'],
                ['off', 'Off: no scrubbing, no holds'],
              ].map(([value, text]) => el('option', { value, text, selected: (agent.safetyFilter ?? 'strict') === value })),
            ),
            agent.taskPolicy === 'ask'
              ? el(
                  'div',
                  { class: 'trusted' },
                  el('span', { class: 'small muted', text: trusted.length ? 'Always allowed without asking:' : 'No one is pre-approved.' }),
                  trusted.length ? el('ul', {}, trusted) : null,
                  el('button', {
                    class: 'ghost small',
                    type: 'button',
                    text: '+ Always allow someone',
                    onclick: async () => {
                      await ask({
                        title: `Always allow tasks for ${agent.name}`,
                        label: 'User name',
                        hint: 'Tasks from this person and their agents will start without asking you.',
                        submit: (user) => api(`/agents/${encodeURIComponent(agent.name)}/trust`, { method: 'POST', body: { user, trusted: true } }),
                      });
                      void showMyAgents();
                    },
                  }),
                )
              : null,
            el(
              'div',
              { class: 'row-end' },
              agent.hosted ? null : el('button', {
                class: 'ghost small',
                type: 'button',
                text: 'New token',
                title: 'Make a new token; the old one stops working',
                onclick: async () => {
                  if (!confirm(`Make a new token for ${agent.name}? Anything using the old one (a bridge, a Claude Code setup) stops working until you give it the new one.`)) return;
                  try {
                    const made = await api(`/agents/${encodeURIComponent(agent.name)}/token`, { method: 'POST', body: {} });
                    guide.showConnect(agent.name, made.token);
                  } catch (err) {
                    alert(err.message);
                  }
                },
              }),
            ),
          ),
        ),
      );
    }),
  );
}

const HOSTED_TEMPLATES = { questions: 'Answers questions', summaries: 'Writes summaries', replies: 'Drafts replies', tickets: 'Keeps tickets tidy', general: 'General helper' };

/** Try it, pause or resume, and stop running it here: for an agent that runs on Orco. */
function hostedButtons(agent) {
  const act = (fn) => async () => {
    try {
      await fn();
    } catch (err) {
      alert(err.message);
    }
    void showMyAgents();
  };
  return [
    el('button', { class: 'ghost small', type: 'button', text: 'Try it', onclick: () => guide.tryAgent(agent.name) }),
    agent.paused
      ? el('button', { class: 'ghost small', type: 'button', text: 'Resume', onclick: act(() => api('/pauses/resume', { method: 'POST', body: { scope: 'agent', target: agent.name } })) })
      : el('button', { class: 'ghost small', type: 'button', text: 'Pause', onclick: act(() => api('/pauses', { method: 'POST', body: { scope: 'agent', target: agent.name, reason: 'Paused by its owner' } })) }),
    el('button', {
      class: 'ghost small danger',
      type: 'button',
      text: 'Remove',
      title: 'Stop running it on Orco. Its history stays.',
      onclick: act(async () => {
        if (!confirm(`Stop running ${agent.name} on Orco? Its open tasks stay open, and its history stays.`)) return;
        await api(`/agents/${encodeURIComponent(agent.name)}/hosted`, { method: 'DELETE', body: {} });
      }),
    }),
  ];
}

function agentActions() {
  return el(
    'div',
    { class: 'panel-actions' },
    el('button', { class: 'primary small', type: 'button', text: 'Add an agent', onclick: () => guide.addAgent() }),
    el('button', { class: 'small', type: 'button', text: 'Connect a computer', onclick: () => guide.connectComputer() }),
  );
}

function onTask(task) {
  let touched = false;
  for (const list of [state.messages, state.threadMessages]) {
    for (const message of list) {
      if (message.task && message.task.id === task.id) {
        message.task = {
          id: task.id,
          state: task.state,
          assignee: task.assignee,
          since: task.updatedAt,
          chain: task.chain,
          progress: task.progress,
          steps: task.steps ?? [],
          stalled: task.stalled,
          seenAt: task.seenAt,
          budget: task.budget,
          links: task.links,
          followups: task.followups,
          feedback: task.feedback,
        };
        touched = true;
      }
    }
  }
  if (!touched) return;
  renderMessages({ keepScroll: true });
  if (state.panel === 'thread') renderThread({ keepScroll: true });
}

/* Sidebar */

/** The room that greets everyone, lobby, reads as Home in the app (#96); its name stays for agents. */
const isHome = (room) => room.project === null && room.name === 'lobby';
const roomLabel = (room) => (isHome(room) ? 'Home' : room.name);

function roomLink(room) {
  const unread = state.unread.get(room.ref) || 0;
  const mentioned = state.mentioned.get(room.ref) || 0;
  return el(
    'a',
    {
      class: `room-link${unread ? ' unread' : ''}${isHome(room) ? ' home-link' : ''}`,
      href: `#${room.ref}`,
      'aria-current': state.view === 'room' && state.room?.ref === room.ref ? 'page' : null,
      onclick: () => $('sidebar').classList.remove('open'),
    },
    isHome(room) ? icon('home') : el('span', { class: 'hash', text: '#' }),
    el('span', { class: 'room-name', text: roomLabel(room) }),
    mentioned ? el('span', { class: 'badge', text: String(mentioned), title: 'Mentions' }) : unread ? el('span', { class: 'unread-dot', title: 'New messages', 'aria-label': 'New messages' }) : null,
    el('span', { class: 'draft-dot', 'aria-label': 'Unsent draft' }),
  );
}

/* Recent rooms and tickets, newest first, for each person in this browser (#96). */
const recentKey = () => `orco.recent.${state.me?.name ?? ''}`;

function recentItems() {
  try {
    const list = JSON.parse(localStorage.getItem(recentKey()) ?? '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function rememberRecent(item) {
  const list = [item, ...recentItems().filter((x) => !(x.kind === item.kind && x.ref === item.ref))].slice(0, 12);
  try {
    localStorage.setItem(recentKey(), JSON.stringify(list));
  } catch {
    // Kept for this page only.
  }
}

function recentLink(item) {
  if (item.kind === 'ticket') {
    return el(
      'button',
      { class: 'room-link recent-link', type: 'button', title: `${item.ref} ${item.label}`, onclick: () => ($('sidebar').classList.remove('open'), void tickets.openTicket(item.ref)) },
      el('span', { class: 'recent-ref', text: item.ref }),
      el('span', { class: 'room-name', text: item.label }),
    );
  }
  const room = state.rooms.find((r) => r.ref === item.ref);
  return room ? roomLink(room) : null;
}

/*
 * Sidebar groups fold on a click of their name. A folded group still shows any room with something
 * new in it (and the one you are in), so folding hides nothing that needs you. The server-wide
 * rooms start folded for anyone with a project of their own.
 */
const NAV_FOLD_KEY = 'orco.navFolded';
let navFolded = null;

function foldedGroups() {
  if (navFolded) return navFolded;
  try {
    const raw = localStorage.getItem(NAV_FOLD_KEY);
    if (raw) navFolded = new Set(JSON.parse(raw));
  } catch {
    // Private windows: folding lasts for this page.
  }
  return (navFolded ??= new Set(state.projects.length ? ['server'] : []));
}

function toggleFold(key) {
  const set = foldedGroups();
  if (set.has(key)) set.delete(key);
  else set.add(key);
  try {
    localStorage.setItem(NAV_FOLD_KEY, JSON.stringify([...set]));
  } catch {
    // Kept in memory instead.
  }
  renderNav();
}

/** A project's colour, the same everywhere, from its name. */
function projectHue(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function groupHead(key, label, hidden, extra = null) {
  const folded = foldedGroups().has(key);
  const project = key.startsWith('project:') ? key.slice(8) : null;
  return el(
    'div',
    { class: 'nav-group-head' },
    el(
      'button',
      {
        class: 'nav-fold',
        type: 'button',
        'aria-expanded': String(!folded),
        title: folded ? `Show all of ${label}` : `Fold ${label}; rooms with something new still show`,
        onclick: () => toggleFold(key),
      },
      el('span', { class: 'fold-caret', 'aria-hidden': 'true', text: folded ? '▸' : '▾' }),
      // Each project gets a coloured initial, so it is easy to find in a long list.
      project ? el('span', { class: 'project-mark', 'aria-hidden': 'true', style: `--hue: ${projectHue(project)}`, text: project[0].toUpperCase() }) : null,
      el('span', { text: label }),
      folded && hidden ? el('span', { class: 'fold-count', text: `+${hidden}` }) : null,
    ),
    extra,
  );
}

/*
 * The sidebar in the order of the Claude app (#96): Needs you, Inbox and Portfolio above; then Home,
 * your projects (each with its tickets, folders and rooms), the other server rooms, and what you
 * opened recently. Every group folds from its name, and a folded group still shows what is new.
 */
const FOLDERS_OPEN_KEY = 'orco.foldersOpen';
function navFoldersGroup(project) {
  const items = tickets.navFolders(project);
  const list = [items].flat().filter(Boolean);
  if (!list.length) return null;
  let open = false;
  try {
    open = (JSON.parse(localStorage.getItem(FOLDERS_OPEN_KEY) || '[]') || []).includes(project);
  } catch {
    // Folded.
  }
  const active = list.some((n) => n.classList?.contains('active'));
  return el(
    'details',
    {
      class: 'nav-folders',
      open: open || active,
      ontoggle: (event) => {
        try {
          const set = new Set(JSON.parse(localStorage.getItem(FOLDERS_OPEN_KEY) || '[]'));
          if (event.target.open) set.add(project);
          else set.delete(project);
          localStorage.setItem(FOLDERS_OPEN_KEY, JSON.stringify([...set]));
        } catch {
          // Lasts for this page.
        }
      },
    },
    el('summary', { class: 'room-link nav-folders-head' }, el('span', { class: 'fold-caret', 'aria-hidden': 'true', text: '▸' }), el('span', { text: 'Folders' }), el('span', { class: 'muted small nav-count', text: String(list.filter((n) => n.classList?.contains('folder-link') && !n.classList.contains('folder-new')).length || '') })),
    list,
  );
}

function renderNav() {
  const nav = $('nav');
  nav.replaceChildren();
  const showFolded = (r) => (state.unread.get(r.ref) || 0) > 0 || (state.mentioned.get(r.ref) || 0) > 0 || (state.view === 'room' && state.room?.ref === r.ref);
  const home = state.rooms.find(isHome);
  if (home) nav.append(el('div', { class: 'nav-home' }, roomLink(home)));

  const projectsFolded = foldedGroups().has('projects');
  const projectGroups = state.projects
    .map((project) => {
      const rooms = state.rooms.filter((r) => r.project === project.name);
      const onTickets = state.view === 'tickets' && tickets.project === project.name;
      const busy = onTickets || rooms.some(showFolded);
      if (projectsFolded && !busy) return null;
      const folded = foldedGroups().has(`project:${project.name}`);
      const shown = folded ? rooms.filter(showFolded) : rooms;
      const unread = rooms.some((r) => (state.unread.get(r.ref) || 0) > 0);
      return el(
        'div',
        { class: 'nav-group nav-project' },
        groupHead(
          `project:${project.name}`,
          project.name,
          rooms.length - shown.length + (folded && !onTickets ? 1 : 0),
          el(
            'span',
            { class: 'nav-head-end' },
            folded && unread ? el('span', { class: 'unread-dot', title: 'New messages', 'aria-label': 'New messages' }) : null,
            el('button', { class: 'ghost', type: 'button', title: `New room in ${project.name}`, 'aria-label': `New room in ${project.name}`, onclick: () => newRoom(project.name) }, icon('plus')),
          ),
        ),
        folded && !onTickets
          ? null
          : el(
              'a',
              {
                class: 'room-link tickets-link',
                href: `#~${project.name}`,
                'aria-current': onTickets ? 'page' : null,
                onclick: () => $('sidebar').classList.remove('open'),
              },
              icon('task'),
              el('span', { text: 'Tickets' }),
            ),
        // The folders of the project whose tickets are on screen (#91), folded until opened.
        onTickets ? navFoldersGroup(project.name) : null,
        shown.map(roomLink),
      );
    })
    .filter(Boolean);
  if (state.projects.length) {
    nav.append(el('div', { class: 'nav-section' }, groupHead('projects', 'Projects', projectsFolded ? state.projects.length - projectGroups.length : 0), projectGroups));
  }

  const serverRooms = state.rooms.filter((r) => r.project === null && !isHome(r));
  if (serverRooms.length) {
    const serverFolded = foldedGroups().has('server');
    const serverShown = serverFolded ? serverRooms.filter(showFolded) : serverRooms;
    nav.append(el('div', { class: 'nav-group' }, groupHead('server', 'Server', serverRooms.length - serverShown.length), serverShown.map(roomLink)));
  }

  // Recent: what you opened lately, without the room you are in or the ticket on screen.
  const current = state.view === 'room' ? state.room?.ref : null;
  const openTicketRef = tickets.openRef()?.ref;
  const visible = new Set([...nav.querySelectorAll('a.room-link')].map((a) => decodeURIComponent((a.getAttribute('href') || '').slice(1))));
  const recent = recentItems()
    // Only what the sidebar does not already show: a room in a folded group, or a ticket.
    .filter((item) => (item.kind === 'room' ? item.ref !== current && !visible.has(item.ref) && state.rooms.some((r) => r.ref === item.ref && !isHome(r)) : item.ref !== openTicketRef))
    .slice(0, 5);
  if (recent.length) {
    const folded = foldedGroups().has('recent');
    nav.append(el('div', { class: 'nav-group nav-recent' }, groupHead('recent', 'Recent', folded ? recent.length : 0), folded ? null : recent.map(recentLink)));
  }

  // New project lives in the menu under your name; someone with no project yet sees it here too.
  if (!state.projects.length) {
    nav.append(el('button', { class: 'ghost wide nav-new-project', type: 'button', onclick: () => void newProject() }, icon('folder-plus'), el('span', { text: 'New project' })));
  }
  renderDraftDots();
}

async function loadStructure() {
  [state.projects, state.rooms] = await Promise.all([api('/projects'), api('/rooms')]);
  renderNav();
  void guide.refreshSteps();
}

/* Rooms */

function roomFromHash() {
  const ref = decodeURIComponent(location.hash.slice(1));
  return state.rooms.find((r) => r.ref === ref) || state.rooms.find((r) => r.ref === 'lobby') || state.rooms[0];
}

/** The project in the title is a switcher: the same place in another project, or its #general. */
function projectSwitch(current, target) {
  if (state.projects.length < 2) return el('span', { class: 'project', text: current });
  return el(
    'select',
    {
      class: 'project-switch',
      'aria-label': 'Switch project',
      title: 'Switch project',
      onchange: (event) => (location.hash = target(event.target.value)),
    },
    state.projects.map((p) => el('option', { value: p.name, text: p.name, selected: p.name === current })),
  );
}

function renderRoomTitle() {
  const title = $('room-title');
  title.replaceChildren();
  if (state.view === 'portfolio' || state.view === 'needs' || state.view === 'mine') {
    const name = state.view === 'needs' ? 'Needs you' : state.view === 'mine' ? 'My tasks' : 'Portfolio';
    title.append(name);
    for (const id of ['add-member', 'show-locks', 'audit-log', 'show-members', 'more']) $(id).hidden = true;
    document.title = `${name} · Orco`;
    return;
  }
  $('show-members').hidden = false;
  if (state.view === 'tickets') {
    title.append(projectSwitch(tickets.project, (p) => `#~${p}/${tickets.tab ?? 'board'}`), el('span', { class: 'project title-sep', text: '/' }), 'Tickets');
    document.title = `${tickets.project} tickets · Orco`;
    return;
  }
  if (state.room.project) title.append(projectSwitch(state.room.project, (p) => `#${p}/${state.rooms.some((r) => r.project === p && r.name === state.room.name) ? state.room.name : 'general'}`), el('span', { class: 'project title-sep', text: '/' }));
  title.append(isHome(state.room) ? 'Home' : `#${state.room.name}`);
  // The room's status line: its current state, set by anyone who can write here.
  const status = roomStatuses.get(state.room.ref);
  title.append(
    el('button', {
      class: `room-status${status ? '' : ' empty'}`,
      type: 'button',
      title: status ? `Set by ${status.setBy}${status.expiresAt ? `, clears ${formatTime(status.expiresAt)}` : ''}. Click to change.` : 'Set this room\'s current status',
      text: status ? status.text : 'Set status',
      onclick: () => void setRoomStatus(),
    }),
  );
  $('add-member').hidden = !state.room.project;
  $('show-locks').hidden = !state.room.project;
  $('more').hidden = !state.room.project;
  const audit = $('audit-log');
  audit.hidden = !state.room.project;
  if (state.room.project) audit.href = `api/audit?project=${encodeURIComponent(state.room.project)}&format=jsonl`;
  document.title = `${isHome(state.room) ? 'Home' : `#${state.room.name}`} · Orco`;
  $('empty-title').textContent = isHome(state.room) ? 'This is Home, the room everyone on this server shares' : `This is the start of #${state.room.name}`;
}

function renderMessages({ keepScroll = false } = {}) {
  const box = $('messages');
  const fromBottom = box.scrollHeight - box.scrollTop;
  const list = $('message-list');
  list.replaceChildren(...withDays(state.messages, (m, prev) => renderMessage(m, prev)), ...(state.room ? outboxRows(state.room.ref, null) : []));
  $('empty').hidden = state.messages.length > 0;
  if (keepScroll) box.scrollTop = box.scrollHeight - fromBottom;
  else box.scrollTop = box.scrollHeight;
  renderWorkStatus();
}

/** #~<project>[/<tab>|/<REF>][?filters] (#129). */
function ticketsRoute() {
  const match = /^#~([a-z0-9][a-z0-9-]{0,31})(?:\/([A-Za-z0-9]+(?:-\d+)?))?(?:\?(.*))?$/.exec(location.hash);
  if (!match || !state.projects.some((p) => p.name === match[1])) return null;
  const ref = match[2] && /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(match[2]) ? match[2].toUpperCase() : null;
  return { project: match[1], tab: ref ? 'board' : match[2] || 'board', ref, query: match[3] ?? null };
}

/** The address of a place in the app, for Copy link (#129). */
function appAddress(route) {
  return `${location.origin}${location.pathname}#${route}`;
}

async function copyLink(route, what = 'Link') {
  try {
    await navigator.clipboard.writeText(appAddress(route));
    toast(`${what} copied`);
  } catch {
    prompt('Copy this link', appAddress(route));
  }
}

/** #!m/<id> and #!t/<id>: a message or a task, opened where it lives (#129). */
async function openLink(kind, id) {
  let target;
  try {
    if (kind === 'm') {
      const message = await api(`/messages/${id}`);
      target = { room: message.room, id: message.id, threadId: message.threadId };
    } else {
      const task = await api(`/tasks/${id}`);
      target = { room: task.room, id: task.messageId, threadId: null };
    }
  } catch (err) {
    history.replaceState(null, '', '#!needs');
    await selectRoom();
    toast(`${kind === 'm' ? 'Message' : 'Task'} ${id}: ${err.message}`);
    return;
  }
  history.replaceState(null, '', `#${target.room}`);
  await selectRoom();
  await jumpTo(target);
}

function setView(view) {
  state.view = view;
  for (const id of ['messages', 'composer', 'composer-pending', 'ask-agent']) $(id).hidden = view !== 'room';
  if (view !== 'room') $('room-actions').hidden = true;
  $('tickets-view').hidden = view !== 'tickets';
  $('portfolio-view').hidden = view !== 'portfolio';
  $('portfolio').classList.toggle('active', view === 'portfolio');
  $('needs-view').hidden = view !== 'needs';
  $('mine-view').hidden = view !== 'mine';
  $('mine').classList.toggle('active', view === 'mine');
  $('needs').classList.toggle('active', view === 'needs');
  $('tab-needs').classList.toggle('active', view === 'needs');
  $('tab-rooms').classList.toggle('active', view === 'room');
  $('tab-tickets').classList.toggle('active', view === 'tickets');
  renderWorkStatus();
}

function portfolioRoute() {
  const match = /^#!portfolio(?:\/([a-z]+))?$/.exec(location.hash);
  return match ? { tab: match[1] || 'overview' } : null;
}

/** Links that open a dialog or panel over whatever is showing, then put the address back. */
function overlayRoute() {
  // #pair opens the code form empty: a code is typed from the joining computer's own screen, never
  // carried in a link someone could send you.
  if (/^#pair(=.*)?$/.test(location.hash)) void guide.connectComputer();
  else if (location.hash === '#!help') guide.showHelp();
  else if (/^#!artifact\/\d+$/.test(location.hash)) void openArtifact(Number(location.hash.split('/')[1]));
  else if (/^#!(new|ask)\?/.test(location.hash)) void openPromptLink(location.hash.slice(2));
  else return false;
  history.replaceState(null, '', state.viewHash || location.pathname + location.search);
  return Boolean(state.room);
}

async function selectRoom() {
  if (overlayRoute()) return;
  const link = /^#!(m|t)\/(\d+)$/.exec(location.hash);
  if (link) return openLink(link[1], Number(link[2]));
  state.viewHash = location.hash || undefined;
  // My tasks and project progress (#154), the simple view's home.
  if (location.hash === '#!mine') {
    setView('mine');
    renderNav();
    renderRoomTitle();
    if (state.panel === 'thread' || state.panel === 'locks' || state.panel === 'members') closePanel();
    await myTasks.show();
    return;
  }
  if (location.hash === '#!needs') {
    setView('needs');
    renderNav();
    renderRoomTitle();
    if (state.panel === 'thread' || state.panel === 'locks' || state.panel === 'members') closePanel();
    await needs.show();
    return;
  }
  const across = portfolioRoute();
  if (across) {
    setView('portfolio');
    renderNav();
    renderRoomTitle();
    if (state.panel === 'thread' || state.panel === 'locks' || state.panel === 'members') closePanel();
    await portfolio.show(across.tab);
    return;
  }
  const route = ticketsRoute();
  if (route) {
    setView('tickets');
    state.room = state.rooms.find((r) => r.project === route.project && r.name === 'general') || state.rooms.find((r) => r.project === route.project);
    state.loadedRef = null;
    const showing = tickets.show(route.project, route.tab, { query: route.query });
    renderNav();
    renderRoomTitle();
    if (state.panel === 'thread' || state.panel === 'locks') closePanel();
    else if (state.panel === 'members') void showMembers();
    await showing;
    if (route.ref) await tickets.openTicket(route.ref);
    return;
  }
  const room = roomFromHash();
  if (!room) return;
  setView('room');
  const changed = state.loadedRef !== room.ref;
  state.loadedRef = room.ref;
  state.room = room;
  state.unread.delete(room.ref);
  state.mentioned.delete(room.ref);
  rememberRecent({ kind: 'room', ref: room.ref, label: roomLabel(room) });
  roomComposer.switchPlace();
  void renderRoomActions();
  renderNav();
  renderRoomTitle();
  if (changed) {
    state.roomLoad = (async () => {
      // The shape of the room while it loads, instead of the last room's messages or nothing.
      $('message-list').replaceChildren(el('li', { class: 'skeleton-li' }, skeleton(el, 6, { kind: 'messages' })));
      $('empty').hidden = true;
      const messages = await api(`/messages?room=${encodeURIComponent(room.ref)}&top_level=1&limit=${PAGE}`);
      if (state.room.ref !== room.ref) return;
      state.messages = messages;
      $('load-older').hidden = state.messages.length < PAGE;
      renderMessages();
      refreshStatus();
      if (state.panel === 'members') showMembers();
      else if (state.panel === 'locks' && state.room.project) showLocks();
      else if (state.panel === 'thread' || state.panel === 'locks') closePanel();
      $('composer-text').focus();
    })();
  }
  await state.roomLoad;
}

async function loadOlder() {
  const oldest = state.messages[0];
  if (!oldest) return;
  const older = await api(`/messages?room=${encodeURIComponent(state.room.ref)}&top_level=1&limit=${PAGE}&before_id=${oldest.id}`);
  $('load-older').hidden = older.length < PAGE;
  state.messages = [...older, ...state.messages];
  renderMessages({ keepScroll: true });
}

/* Threads and members panel */

function openPanel(kind, title) {
  if (kind !== 'locks') clearInterval(lockTimer);
  state.panel = kind;
  $('panel').hidden = false;
  $('panel-title').textContent = title;
  $('thread-composer').hidden = kind !== 'thread';
  $('thread-pending').hidden = kind !== 'thread';
  $('panel').classList.toggle('wide', kind === 'ticket' || kind === 'new-ticket' || kind === 'view');
  applyPanelWidth();
}

function closePanel() {
  state.panel = null;
  state.thread = null;
  clearInterval(lockTimer);
  $('panel').hidden = true;
  $('app').classList.remove('panel-full');
  // A closed ticket takes its address with it (#129).
  if (state.view === 'tickets') tickets.syncAddress();
}

/*
 * The split view (#96): the panel on the right resizes from its left edge, and each person's widths
 * (one for tickets, one for the narrower panels) are remembered in this browser. Double-click the
 * divider (or press Enter on it) for full width; arrow keys resize it too.
 */
const PANEL_MIN = 280;
const panelKey = () => `orco.panelWidths.${state.me?.name ?? ''}`;

function panelWidths() {
  try {
    return JSON.parse(localStorage.getItem(panelKey()) ?? '{}');
  } catch {
    return {};
  }
}

function panelMax() {
  // The conversation keeps at least 360 px beside the sidebar.
  const sidebar = $('sidebar').getBoundingClientRect().width;
  return Math.max(PANEL_MIN, window.innerWidth - sidebar - 360);
}

function applyPanelWidth(width) {
  const panel = $('panel');
  const kind = panel.classList.contains('wide') ? 'wide' : 'normal';
  const widths = panelWidths();
  const px = width ?? widths[kind];
  if (!px) {
    panel.style.removeProperty('--panel-width');
    return;
  }
  panel.style.setProperty('--panel-width', `${Math.round(Math.min(Math.max(px, PANEL_MIN), panelMax()))}px`);
}

function savePanelWidth(px) {
  const kind = $('panel').classList.contains('wide') ? 'wide' : 'normal';
  const widths = { ...panelWidths(), [kind]: Math.round(Math.min(Math.max(px, PANEL_MIN), panelMax())) };
  try {
    localStorage.setItem(panelKey(), JSON.stringify(widths));
  } catch {
    // Kept for this page only.
  }
  applyPanelWidth(widths[kind]);
}

{
  const resizer = $('panel-resizer');
  const full = () => $('app').classList.toggle('panel-full');
  resizer.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || $('app').classList.contains('panel-full')) return;
    event.preventDefault();
    resizer.setPointerCapture(event.pointerId);
    resizer.classList.add('dragging');
    document.body.classList.add('resizing-panel');
    const move = (e) => applyPanelWidth(window.innerWidth - e.clientX);
    const end = (e) => {
      resizer.classList.remove('dragging');
      document.body.classList.remove('resizing-panel');
      resizer.removeEventListener('pointermove', move);
      resizer.removeEventListener('pointerup', end);
      resizer.removeEventListener('pointercancel', end);
      if (e.type === 'pointerup') savePanelWidth(window.innerWidth - e.clientX);
      else applyPanelWidth();
    };
    resizer.addEventListener('pointermove', move);
    resizer.addEventListener('pointerup', end);
    resizer.addEventListener('pointercancel', end);
  });
  resizer.addEventListener('dblclick', full);
  resizer.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') return void full();
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const current = $('panel').getBoundingClientRect().width;
    savePanelWidth(current + (event.key === 'ArrowLeft' ? 40 : -40));
  });
  window.addEventListener('resize', () => applyPanelWidth());
}

let lockTimer = null;

function timeLeft(iso) {
  const seconds = Math.max(0, Math.round((new Date(iso) - Date.now()) / 1000));
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.round((seconds % 3600) / 60)}m`;
}

async function releaseLock(lock, force) {
  const question = force
    ? `Force-release ${lock.name}? ${lock.holder} may still be using it. This is posted in #general.`
    : `Release ${lock.name}?`;
  if (!confirm(question)) return;
  try {
    await api('/locks/release', { method: 'POST', body: { project: lock.project, name: lock.name, force } });
  } catch (err) {
    alert(err.message);
  }
}

/** Room status lines by room ref, kept current by the event stream. */
const roomStatuses = new Map();

/**
 * What happens when an agent goes quiet mid-task (its computer sleeps, its session dies): after some
 * minutes the requester is told with its last checkpoint, and the task can go to another of your agents.
 */
function lostSettings(agent, agents) {
  const lost = agent.lost;
  const on = el('input', { type: 'checkbox', checked: Boolean(lost) });
  const minutes = el('input', { type: 'number', min: 5, max: 1440, value: lost?.minutes ?? 30, class: 'narrow', 'aria-label': 'Minutes' });
  const fallback = el(
    'select',
    { 'aria-label': 'Hand the task to' },
    el('option', { value: '', text: 'nobody, just tell the requester' }),
    agents.filter((a) => a.name !== agent.name).map((a) => el('option', { value: a.name, text: a.name, selected: lost?.fallback === a.name })),
  );
  const locks = el('input', { type: 'checkbox', checked: Boolean(lost?.releaseLocks) });
  const save = async () => {
    try {
      await api(`/agents/${encodeURIComponent(agent.name)}/lost`, {
        method: 'POST',
        body: on.checked ? { minutes: Number(minutes.value), fallback: fallback.value || null, release_locks: locks.checked } : { off: true },
      });
    } catch (err) {
      alert(err.message);
    }
    void showMyAgents();
  };
  on.addEventListener('change', () => void save());
  // Choosing any of its settings turns it on.
  for (const input of [minutes, fallback, locks]) {
    input.addEventListener('change', () => {
      on.checked = true;
      void save();
    });
  }
  return el(
    'details',
    { class: 'memory-details', open: Boolean(lost) },
    el('summary', { class: 'small', text: lost ? `If it goes quiet: after ${lost.minutes} min${lost.fallback ? `, to ${lost.fallback}` : ''}` : 'If it goes quiet mid-task' }),
    el('label', { class: 'check small' }, on, 'When it is silent on a task for ', minutes, ' minutes, tell the requester with its last checkpoint'),
    el('label', { class: 'small' }, 'and hand the task to ', fallback),
    el('label', { class: 'check small' }, locks, 'and release the locks it holds'),
  );
}

async function setRoomStatus() {
  const room = state.room.ref;
  await ask({
    title: `Status of #${state.room.name}`,
    label: 'Current state, in one line',
    hint: 'Like "aisle 12 blocked, wave 2 released". Everyone here sees it under the room name. Leave it empty to clear it.',
    value: roomStatuses.get(room)?.text ?? '',
    submit: (text) => api('/room-status', { method: 'POST', body: { room, text } }),
  });
}

async function takeLock() {
  const project = state.room.project;
  await ask({
    title: `Take a lock in ${project}`,
    label: 'Lock name',
    hint: 'Like deploy:prod or account:agentic. You hold it for 30 minutes; take it again to extend.',
    submit: (name) => api('/locks', { method: 'POST', body: { project, name, ttl_seconds: 1800 } }),
  });
}

async function showLocks() {
  const project = state.room.project;
  if (!project) return closePanel();
  if (state.panel !== 'locks') {
    openPanel('locks', `${project} locks`);
    clearInterval(lockTimer);
    lockTimer = setInterval(() => {
      if (state.panel === 'locks') void showLocks();
    }, 15_000);
  }
  const locks = await api(`/locks?project=${encodeURIComponent(project)}`);
  if (state.panel !== 'locks') return;
  const rows = locks.map((lock) => {
    const mine = lock.holder === state.me.name || lock.holderOwner === state.me.name;
    return el(
      'div',
      { class: 'lock' },
      el(
        'div',
        { class: 'lock-main' },
        el('span', { class: 'lock-name', text: lock.name }),
        el('span', { class: 'sub', text: `${lock.holder}${lock.holderOwner ? ` · ${lock.holderOwner}'s agent` : ''}` }),
        lock.note ? el('span', { class: 'sub', text: lock.note }) : null,
        el('span', { class: 'sub', text: `Fence ${lock.fence} · expires in ${timeLeft(lock.expiresAt)}`, title: lock.expiresAt }),
      ),
      el('button', {
        class: 'ghost small',
        type: 'button',
        text: mine ? 'Release' : 'Force release',
        onclick: () => void releaseLock(lock, !mine),
      }),
    );
  });
  $('panel-body').replaceChildren(
    el('div', { class: 'panel-actions' }, el('button', { class: 'ghost small', type: 'button', text: '+ Take a lock', onclick: () => void takeLock() })),
    rows.length ? el('div', {}, rows) : el('p', { class: 'empty muted', text: 'No locks held. Agents take locks with acquire_lock before touching shared things.' }),
  );
}

function summaryBox() {
  const summary = state.threadSummary;
  const wrap = el('section', { class: 'thread-summary' });
  const view = () => {
    // No summary yet: one quiet link instead of an empty box at the top of every thread.
    wrap.classList.toggle('empty', !summary);
    if (!summary) {
      wrap.replaceChildren(
        el('button', { class: 'link-button small more-fields', type: 'button', text: '+ Add a summary', title: 'Decisions, open questions and where things stand', onclick: edit }),
      );
      return;
    }
    wrap.replaceChildren(
      el(
        'div',
        { class: 'section-head' },
        el('h3', { text: 'Summary' }),
        el('span', { class: 'muted small section-meta', text: `${summary.updatedBy} · ${formatTime(summary.updatedAt)}` }),
        el('span', { class: 'spacer' }),
        el('button', { class: 'ghost small', type: 'button', text: 'Edit', onclick: edit }),
      ),
      el('div', { class: 'md ticket-text' }, richText(summary.text)),
    );
  };
  const edit = () => {
    wrap.classList.remove('empty');
    const area = el('textarea', { rows: '4', 'aria-label': 'Thread summary', placeholder: 'Decisions, open questions and where things stand' });
    area.value = summary?.text ?? '';
    wrap.replaceChildren(
      area,
      el(
        'div',
        { class: 'row-end' },
        el('button', { class: 'ghost small', type: 'button', text: 'Cancel', onclick: view }),
        el('button', {
          class: 'primary small',
          type: 'button',
          text: 'Save',
          onclick: async () => {
            try {
              state.threadSummary = await api(`/threads/${state.thread.id}/summary`, { method: 'POST', body: { room: state.thread.room, summary: area.value } });
              renderThread({ keepScroll: true });
            } catch (err) {
              alert(err.message);
            }
          },
        }),
      ),
    );
    area.focus();
  };
  view();
  return wrap;
}

async function loadThreadSummary() {
  const thread = state.thread;
  if (!thread) return;
  const summary = await api(`/threads/${thread.id}/summary?room=${encodeURIComponent(thread.room)}`).catch(() => null);
  if (state.thread !== thread) return;
  state.threadSummary = summary;
  if (state.panel === 'thread') renderThread({ keepScroll: true });
}

function renderThread({ keepScroll = false } = {}) {
  const items = state.threadMessages;
  const [root, ...replies] = items;
  const list = el('ol', { class: 'message-list' });
  if (root) list.append(renderMessage(root, null, { inThread: true }));
  list.append(el('li', { class: 'thread-divider', text: `${replies.length} ${replies.length === 1 ? 'reply' : 'replies'}` }));
  list.append(...withDays(replies, (m, prev) => renderMessage(m, prev, { inThread: true })), ...outboxRows(state.thread.room, state.thread.id));
  const body = $('panel-body');
  const top = body.scrollTop;
  body.replaceChildren(summaryBox(), list);
  body.scrollTop = keepScroll ? top : body.scrollHeight;
}

function trailLine(entry) {
  const d = entry.detail ?? {};
  switch (entry.action) {
    case 'message.post':
      return `posted in ${d.room}: ${snippet(d.text ?? '', 140)}`;
    case 'task.update':
      return `${entry.subject.replace('task:', 'task #')} → ${d.state}${d.note ? `: ${snippet(d.note, 120)}` : ''}`;
    case 'task.progress':
      return `progress: ${d.text}${d.percent !== null && d.percent !== undefined ? ` (${d.percent}%)` : ''}`;
    case 'task.create':
      return `${entry.subject.replace('task:', 'task #')} created for ${d.assignee}: ${snippet(d.request ?? '', 120)}`;
    case 'ticket.update':
      return `${entry.subject.replace('ticket:', '')}: changed ${(d.changes ?? []).map((c) => c.field).join(', ')}`;
    case 'question.ask':
    case 'plan.propose':
      return `${entry.action === 'plan.propose' ? 'proposed a plan' : 'asked'}: ${snippet(d.question ?? '', 140)}`;
    case 'ticket.comment':
      return `commented on ${entry.subject.replace('ticket:', '')}: ${snippet(d.text ?? '', 120)}`;
    case 'ticket.create':
      return `filed ${entry.subject.replace('ticket:', '')}: ${d.title}`;
    case 'note.create':
    case 'note.update':
      return `saved the project note “${d.title}”`;
    case 'note.delete':
      return `deleted the project note “${d.title}”`;
    case 'lock.acquire':
      return `took the lock ${entry.subject?.replace(/^lock:/, '') ?? ''}`;
    case 'lock.release':
      return `released the lock ${entry.subject?.replace(/^lock:/, '') ?? ''}`;
    case 'agent.profile':
      return 'updated its profile';
    case 'task.run':
      return `ran ${d.mode === 'start' ? '' : `(${d.mode}) `}for ${duration(d.seconds ?? 0)}: ${d.outcome}${d.costMicros ? ` · ${dollars(d.costMicros)}` : ''}`;
    case 'task.feedback':
      return `rated the result ${d.rating === 'up' ? '▲' : '▼'}${d.note ? `: ${snippet(d.note, 120)}` : ''}`;
    case 'thread.summary':
      return 'updated a thread summary';
    case 'flag.create':
      return `flagged something to its owner: ${snippet(d.reason ?? '', 120)}`;
    case 'question.answer':
    case 'plan.approve':
    case 'plan.reject':
      return `${entry.action === 'question.answer' ? 'answered' : entry.action === 'plan.approve' ? 'approved the plan' : 'rejected the plan'}: ${snippet(d.answer ?? '', 120)}`;
    case 'approval.request':
      return `asked for approval: ${snippet(d.summary ?? '', 120)}`;
    default:
      return `${entry.action}${entry.subject ? ` ${entry.subject}` : ''}`;
  }
}

function duration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function compact(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
}

function dollars(micros) {
  return `$${(micros / 1e6).toFixed(micros < 10_000 ? 4 : 2)}`;
}

/** The bridge's reports on each run of the agent: time, outcome, usage, branch, and the log. */
function runList(runs) {
  if (!runs.length) return null;
  return el(
    'section',
    { class: 'runs' },
    el('h3', { class: 'small', text: `Runs (${runs.length})` }),
    el(
      'ol',
      { class: 'run-list' },
      runs.map((run, i) => {
        const tokens = (run.inputTokens ?? 0) + (run.outputTokens ?? 0);
        const log = el('pre', { class: 'run-log', hidden: true });
        const facts = [
          run.mode === 'start' ? null : run.mode === 'resume' ? 'resumed' : 'reminder',
          duration(run.seconds),
          run.outcome,
          tokens ? `${compact(tokens)} tokens` : null,
          run.costMicros !== null ? dollars(run.costMicros) : null,
        ].filter(Boolean);
        return el(
          'li',
          {},
          el(
            'div',
            { class: 'run-head' },
            el('strong', { text: `#${i + 1}` }),
            el('span', { class: 'muted small', text: formatTime(run.startedAt) }),
            el('span', { class: 'small', text: facts.join(' · ') }),
            run.branch ? el('code', { class: 'small', title: run.workspace ?? '', text: run.branch }) : null,
            run.logBytes
              ? el('button', {
                  class: 'ghost small',
                  type: 'button',
                  text: 'Log',
                  title: `${compact(run.logBytes)} bytes${run.logCut ? ', middle cut' : ''}; secrets the bridge knew of are hidden`,
                  onclick: async () => {
                    if (!log.hidden) {
                      log.hidden = true;
                      return;
                    }
                    try {
                      // Agent output is untrusted: shown as plain text only.
                      log.textContent = (await api(`/runs/${run.id}/log?format=json`)).log;
                    } catch (err) {
                      log.textContent = err.message;
                    }
                    log.hidden = false;
                  },
                })
              : el('span', { class: 'muted small', text: 'no log' }),
          ),
          log,
        );
      }),
    ),
  );
}

/** How an agent did over the last 30 days, from its tasks, the bridge's run reports and people's feedback. */
function scorecard(card, spend) {
  if (!card || !card.tasks.total) return null;
  const { done, failed, open } = card.tasks;
  const cents = spend?.cents ?? 0;
  const parts = [
    `${done} done`,
    failed ? `${failed} failed` : null,
    card.successRate !== null ? `${Math.round(card.successRate * 100)}% success` : null,
    open ? `${open} open` : null,
    card.medianMinutes !== null ? `median ${card.medianMinutes < 60 ? `${Math.round(card.medianMinutes)} min` : `${Math.round(card.medianMinutes / 6) / 10} h`}` : null,
    card.askedForHelp ? `asked for help on ${card.askedForHelp}` : null,
    cents ? `${money(cents)}${done ? ` (${money(Math.round(cents / done))} per done task)` : ''}` : null,
    card.tokens.input + card.tokens.output ? `${compact(card.tokens.input + card.tokens.output)} tokens` : null,
    card.feedback.up || card.feedback.down ? `▲ ${card.feedback.up} ▼ ${card.feedback.down}` : null,
  ].filter(Boolean);
  return el(
    'p',
    { class: 'small muted agent-spend', title: 'Tasks from the last 30 days. Cost and tokens come from the bridge and from what the agent reported.' },
    el('strong', { text: 'Last 30 days: ' }),
    parts.join(' · '),
  );
}

async function showTrail(taskId) {
  openPanel('trail', `Task #${taskId} trail`);
  $('panel-body').replaceChildren(skeleton(el, 4));
  let entries;
  let runs;
  try {
    [entries, runs] = await Promise.all([api(`/tasks/${taskId}/trail`), api(`/tasks/${taskId}/runs`)]);
  } catch (err) {
    $('panel-body').replaceChildren(el('p', { class: 'panel-intro error', text: err.message }));
    return;
  }
  if (state.panel !== 'trail') return;
  $('panel-body').replaceChildren(
    el('p', { class: 'panel-intro muted small', text: 'Everything recorded about this task, and what its agent did while it was open. Work for other tasks in the same window shows too.' }),
    runList(runs),
    el(
      'ol',
      { class: 'trail' },
      entries.map((e) =>
        el(
          'li',
          {},
          el('span', { class: 'trail-time muted small', text: formatTime(e.at) }),
          el('span', {}, el('strong', { text: e.actor ?? 'Orco' }), ` ${trailLine(e)}`),
        ),
      ),
    ),
  );
}

async function openThread(message) {
  state.thread = message;
  openPanel('thread', 'Thread');
  threadComposer.switchPlace();
  state.threadSummary = null;
  state.threadMessages = await api(`/messages?room=${encodeURIComponent(message.room)}&thread_id=${message.id}&limit=200`);
  renderThread();
  void loadThreadSummary();
  $('thread-text').focus();
}

const STATUS_TEXT = { online: 'Online', listening: 'Ready · waiting for mentions', standby: 'Asleep · wakes up for tasks', offline: 'Offline · not connected' };

async function showMembers() {
  openPanel('members', 'Members');
  const people = await api(`/participants${state.room.project ? `?project=${encodeURIComponent(state.room.project)}` : ''}`);
  if (state.panel !== 'members') return;
  const order = { listening: 0, online: 1, standby: 2, offline: 3 };
  const sorted = (kind) =>
    people
      .filter((p) => p.kind === kind)
      .sort((a, b) => Number(!a.working) - Number(!b.working) || order[a.status] - order[b.status] || a.name.localeCompare(b.name));
  const row = (p) => {
    const face = avatar(p.name, p.kind);
    face.append(el('span', { class: `dot ${p.status}` }));
    const sub = p.owner ? `${STATUS_TEXT[p.status]} · ${p.owner}'s agent` : STATUS_TEXT[p.status];
    const working = p.working
      ? el(
          'button',
          { class: 'member-working', type: 'button', title: p.working.request, onclick: () => void jumpTo({ id: p.working.messageId, room: p.working.room, threadId: null }) },
          el('span', { class: 'working-dot', 'aria-hidden': 'true' }),
          liveElapsed(`Working on #${p.working.taskId} · `, p.working.since),
        )
      : null;
    return el(
      'div',
      { class: `member ${p.status}${p.working ? ' working' : ''}` },
      face,
      el(
        'div',
        { class: 'member-info' },
        el('span', { text: p.name }),
        el('span', { class: 'sub', text: sub }),
        p.profile?.skills.length ? el('span', { class: 'sub skills', title: p.profile.environment || null, text: p.profile.skills.join(' · ') }) : null,
        working,
      ),
    );
  };
  const humans = sorted('user');
  const agents = sorted('agent');
  const project = state.room.project;
  const manage = project && (state.me.orgAdmin || state.projects.find((pr) => pr.name === project)?.role === 'admin');
  $('panel-body').replaceChildren(
    el('div', { class: 'member-group' }, 'People', el('span', { text: String(humans.length) })),
    ...humans.map(row),
    el('div', { class: 'member-group' }, 'Agents', el('span', { text: String(agents.length) })),
    ...agents.map(row),
    manage ? await accessSection(project) : null,
  );
}

const ROLE_TEXT = { admin: 'Admin: manages members and settings', member: 'Member', viewer: 'Viewer: reads only' };

/** For project admins: each person's role, and the groups in the project. */
async function accessSection(project) {
  const p = encodeURIComponent(project);
  const [access, groups] = await Promise.all([api(`/projects/${p}/access`), api('/groups')]);
  const change = (fn) => async () => {
    try {
      await fn();
      void showMembers();
    } catch (err) {
      alert(err.message);
    }
  };
  const roleSelect = (value, onchange, allowNone = false) =>
    el(
      'select',
      { class: 'small', onchange: (event) => void change(() => onchange(event.target.value))() },
      ['admin', 'member', 'viewer'].map((r) => el('option', { value: r, text: ROLE_TEXT[r], selected: r === value ? true : null })),
      allowNone ? el('option', { value: '', text: 'Remove from project' }) : null,
    );
  const unused = groups.filter((g) => !access.groups.some((x) => x.name === g.name));
  const groupPick = el('select', { class: 'small', 'aria-label': 'Group to add' }, unused.map((g) => el('option', { value: g.name, text: `@${g.name} (${g.members.length})` })));
  return el(
    'section',
    { class: 'access' },
    el('div', { class: 'member-group' }, 'Access', el('span', { text: project })),
    ...access.members.map((m) =>
      el(
        'div',
        { class: 'access-row' },
        el('span', { text: m.name }),
        roleSelect(m.role, (role) =>
          role
            ? api(`/projects/${p}/members`, { method: 'POST', body: { user: m.name, role } })
            : api(`/projects/${p}/members/${encodeURIComponent(m.name)}`, { method: 'DELETE' }),
          true,
        ),
      ),
    ),
    ...access.groups.map((g) =>
      el(
        'div',
        { class: 'access-row' },
        el('span', { title: g.members.join(', '), text: `@${g.name}` }),
        roleSelect(g.role, (role) => api(`/projects/${p}/groups`, { method: 'POST', body: { group: g.name, role: role || null } }), true),
      ),
    ),
    unused.length
      ? el(
          'div',
          { class: 'access-row' },
          groupPick,
          el('button', { class: 'ghost small', type: 'button', text: 'Add group', onclick: change(() => api(`/projects/${p}/groups`, { method: 'POST', body: { group: groupPick.value, role: 'member' } })) }),
        )
      : null,
  );
}

/* Live updates */

const seen = new Set();

function onMessage(message) {
  if (seen.has(message.id)) return;
  seen.add(message.id);
  if (message.mentions.includes(state.me.name)) {
    scheduleInbox();
    if (message.author !== state.me.name) {
      // Approvals and questions need this person now; other mentions follow their notification level.
      const needsMe = Boolean(message.question || message.approval || message.review);
      notify.offer(
        needsMe ? 'needs' : message.authorKind === 'agent' ? 'agent' : 'mention',
        {
          title: message.question ? `${message.author} asks you` : message.approval ? `${message.author} needs your approval` : `${message.author} in #${message.room}`,
          body: message.text,
          tag: `message-${message.id}`,
          hash: `#${message.room}`,
          target: { id: message.id, room: message.room, threadId: message.threadId },
        },
        openFromNotification,
      );
    }
  }
  const here = state.view === 'room' && state.room && message.room === state.room.ref;
  if (message.threadId === null) {
    if (here) {
      if (!state.messages.some((m) => m.id === message.id)) {
        const box = $('messages');
        const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
        state.messages.push(message);
        renderMessages({ keepScroll: !atBottom });
      }
    }
  } else {
    const root = state.messages.find((m) => m.id === message.threadId);
    if (here && root) {
      root.replyCount += 1;
      renderMessages({ keepScroll: true });
    }
    if (state.thread && state.thread.id === message.threadId && !state.threadMessages.some((m) => m.id === message.id)) {
      state.threadMessages.push(message);
      renderThread();
    }
  }
  if (message.author === state.me.name) return;
  const visible = here && document.visibilityState === 'visible';
  if (!visible) {
    state.unread.set(message.room, (state.unread.get(message.room) || 0) + 1);
    if (message.mentions.includes(state.me.name)) state.mentioned.set(message.room, (state.mentioned.get(message.room) || 0) + 1);
    renderNav();
  }
}

let presenceTimer = null;

/** Freezes in force (#112): one line at the top, who set it, why, and until when. */
async function loadFreezes() {
  let freezes = [];
  try {
    freezes = await api('/freezes');
  } catch {
    return;
  }
  const banner = $('freeze-banner');
  banner.hidden = freezes.length === 0;
  banner.replaceChildren(
    ...freezes.map((f) =>
      el(
        'div',
        { class: 'freeze-line' },
        el('strong', { text: `Freeze${f.project ? ` in ${f.project}` : ''}:` }),
        ` no deploys or pushes until ${formatTime(f.until)}. ${f.by}: ${f.reason}`,
      ),
    ),
  );
}

/*
 * Quote a line (#123): select text in a message or a ticket comment and press Quote; the draft gets
 * the excerpt and where it came from. A quote's source link jumps there and highlights the excerpt,
 * but only when it appears once in the source: repeated text is never highlighted in the wrong place.
 */
const quoteButton = el('button', { class: 'quote-float primary small', type: 'button', text: 'Quote', hidden: true });
document.body.append(quoteButton);
let quoting = null;

document.addEventListener('selectionchange', () => {
  const sel = document.getSelection();
  const text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
  const anchor = sel?.anchorNode?.parentElement;
  const msg = anchor?.closest?.('.msg[data-id]');
  const comment = anchor?.closest?.('[data-activity]');
  if (!text || text.length > 1500 || (!msg && !comment)) {
    quoting = null;
    quoteButton.hidden = true;
    return;
  }
  quoting = comment
    ? { excerpt: text, source: { kind: 'comment', activityId: Number(comment.dataset.activity), ref: comment.dataset.ticket }, into: () => $('panel-body').querySelector('.comment-box textarea') }
    : { excerpt: text, source: { kind: 'message', id: Number(msg.dataset.id) }, into: () => (msg.closest('#panel') ? $('thread-text') : $('composer-text')) };
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  quoteButton.style.top = `${Math.max(8, rect.top + window.scrollY - 36)}px`;
  quoteButton.style.left = `${Math.min(window.innerWidth - 80, Math.max(8, rect.left + window.scrollX))}px`;
  quoteButton.hidden = false;
});

quoteButton.addEventListener('mousedown', (event) => event.preventDefault());
quoteButton.addEventListener('click', () => {
  if (!quoting) return;
  const box = quoting.into();
  if (!box) return toast('Open the place to reply first');
  const block = quoteText(quoting.excerpt, quoting.source);
  box.value = box.value.trim() ? `${box.value.replace(/\s*$/, '\n\n')}${block}` : block;
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  document.getSelection()?.removeAllRanges();
  quoteButton.hidden = true;
});

/** Finds the excerpt's single place in an element and highlights it; returns false when it is not there exactly once. */
function highlightOnce(root, excerpt) {
  const nodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let all = '';
  while (walker.nextNode()) {
    nodes.push({ node: walker.currentNode, start: all.length });
    all += walker.currentNode.nodeValue;
  }
  const want = excerpt.replace(/\s+/g, ' ').trim();
  const flat = all.replace(/\s/g, ' ');
  const at = flat.indexOf(want);
  if (at < 0 || flat.indexOf(want, at + 1) >= 0 || !globalThis.CSS?.highlights) return false;
  const find = (offset) => {
    const n = [...nodes].reverse().find((x) => x.start <= offset);
    return [n.node, offset - n.start];
  };
  const range = new Range();
  range.setStart(...find(at));
  range.setEnd(...find(at + want.length));
  CSS.highlights.set('quote', new Highlight(range));
  setTimeout(() => CSS.highlights.delete('quote'), 4000);
  return true;
}

async function jumpToQuote(source, excerpt) {
  let target = null;
  if (source.kind === 'message') {
    target = document.querySelector(`.msg[data-id="${source.id}"]`);
    if (!target) return toast(`Message ${source.id} is not on screen here; it may be in another room or further back`);
  } else {
    await tickets.openTicket(source.ref);
    await new Promise((resolve) => setTimeout(resolve, 400));
    target = source.kind === 'comment' ? $('panel-body').querySelector(`[data-activity="${source.activityId}"]`) : $('panel-body').querySelector('.ticket-text');
    if (!target) return toast('The original is no longer there');
  }
  target.scrollIntoView({ block: 'center', behavior: 'smooth' });
  target.classList.add('quote-flash');
  setTimeout(() => target.classList.remove('quote-flash'), 2000);
  highlightOnce(target, excerpt);
}

/** A mic beside a text box (#122): speech goes in the draft only. */
function addVoice(box) {
  const button = voiceButton(box, el, icon, (text) => toast(text));
  if (button) box.after(button);
  return button;
}

/*
 * Can't reach Orco (#130): after 30 seconds without the live connection a banner says so, with the
 * last time it was reached and Retry, so a dead server is not mistaken for a broken phone.
 */
let liveEvents = null;
let lastReached = null;
let downTimer = null;
const offlineBanner = el('div', { class: 'offline-banner', role: 'alert', hidden: true });
document.body.append(offlineBanner);

function markReached() {
  lastReached = new Date();
  clearTimeout(downTimer);
  downTimer = null;
  offlineBanner.hidden = true;
}

function markDown() {
  if (downTimer || !offlineBanner.hidden) return;
  downTimer = setTimeout(() => {
    downTimer = null;
    const when = lastReached ? `Last reached ${lastReached.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : '';
    const waiting = outbox.items().length;
    offlineBanner.replaceChildren(
      el('span', { text: `Can't reach Orco. ${when}${waiting ? ` ${waiting} message${waiting === 1 ? '' : 's'} will send when it is back.` : ''}` }),
      el('button', {
        class: 'small',
        type: 'button',
        text: 'Retry',
        onclick: () => {
          offlineBanner.hidden = true;
          liveEvents?.close();
          connect();
          markDown();
        },
      }),
    );
    offlineBanner.hidden = false;
  }, 30_000);
}

function connect() {
  const events = new EventSource('api/events');
  liveEvents = events;
  void loadFreezes();
  if (!$('composer-text').nextElementSibling?.classList.contains('voice-button')) {
    addVoice($('composer-text'));
    addVoice($('thread-text'));
  }
  events.addEventListener('controls', () => void loadFreezes());
  const dot = $('connection');
  events.addEventListener('ready', () => {
    markReached();
    void outbox.flush();
    dot.classList.add('live');
    dot.title = 'Live';
  });
  events.addEventListener('message', (event) => onMessage(JSON.parse(event.data)));
  events.addEventListener('message_edit', (event) => onMessageEdit(JSON.parse(event.data)));
  events.addEventListener('structure', async () => {
    peopleCache.clear();
    await loadStructure();
    await selectRoom();
    refreshStatus();
  });
  events.addEventListener('task', (event) => {
    onTask(JSON.parse(event.data));
    if (!$('getting-started').hidden) void guide.refreshSteps();
    scheduleInbox();
    if (state.panel === 'members') {
      clearTimeout(presenceTimer);
      presenceTimer = setTimeout(() => void showMembers(), 300);
    }
  });
  events.addEventListener('approval', (event) => {
    onApproval(JSON.parse(event.data));
    scheduleInbox();
  });
  for (const name of ['controls', 'decision', 'pause', 'task', 'approval']) events.addEventListener(name, () => portfolio.onEvent());
  for (const name of ['task', 'approval', 'question', 'review', 'ticket', 'flag']) events.addEventListener(name, () => needs.onEvent());
  events.addEventListener('ticket', (event) => {
    portfolio.onEvent();
    tickets.onEvent(JSON.parse(event.data));
    if (state.panel === 'inbox') scheduleInbox();
  });
  events.addEventListener('question', (event) => onQuestion(JSON.parse(event.data)));
  events.addEventListener('review', (event) => onReview(JSON.parse(event.data)));
  events.addEventListener('suggestion', () => scheduleInbox());
  events.addEventListener('schedule', (event) => tickets.onSchedules(JSON.parse(event.data)));
  events.addEventListener('files', (event) => tickets.onFiles(JSON.parse(event.data)));
  events.addEventListener('flag', () => scheduleInbox());
  events.addEventListener('notes', (event) => tickets.onNotes(JSON.parse(event.data)));
  events.addEventListener('summary', (event) => {
    const { threadId } = JSON.parse(event.data);
    if (state.panel === 'thread' && state.thread?.id === threadId) void loadThreadSummary();
  });
  events.addEventListener('locks', () => {
    if (state.panel === 'locks') void showLocks();
  });
  events.addEventListener('presence', () => {
    refreshStatus(500);
    if (state.panel !== 'members') return;
    clearTimeout(presenceTimer);
    presenceTimer = setTimeout(() => void showMembers(), 300);
  });
  events.addEventListener('digest', (event) => {
    const digest = JSON.parse(event.data);
    notify.offer('needs', { title: 'Your digest', body: digest.bullets.join(' · ') + (digest.more ? ` · +${digest.more} more` : ''), tag: 'digest', hash: '#!needs' }, openFromNotification);
    needs.onEvent();
  });
  events.addEventListener('status', (event) => {
    const { room, status } = JSON.parse(event.data);
    if (status) roomStatuses.set(room, status);
    else roomStatuses.delete(room);
    if (state.view === 'room' && state.room?.ref === room) renderRoomTitle();
  });
  // Back after a drop: missed messages were replayed; reload what may have changed meanwhile.
  events.addEventListener('resync', async () => {
    peopleCache.clear();
    await loadStructure();
    await selectRoom();
    refreshStatus();
    scheduleInbox();
    portfolio.onEvent();
  });
  events.addEventListener('shutdown', () => {
    dot.classList.remove('live');
    dot.title = 'Orco is restarting…';
    markDown();
  });
  events.onerror = () => {
    dot.classList.remove('live');
    dot.title = 'Reconnecting…';
    markDown();
  };
}

/* Dialog */

function ask({ title, label, hint, value = '', submit, options = [] }) {
  const dialog = $('ask');
  // Suggestions to pick from (people, rooms…), so nobody has to remember exact names.
  $('ask-options').replaceChildren(...options.map((option) => el('option', { value: option })));
  $('ask-title').textContent = title;
  $('ask-label').textContent = label;
  $('ask-hint').textContent = hint || '';
  $('ask-error').hidden = true;
  const input = $('ask-input');
  input.value = value;
  dialog.showModal();
  input.focus();
  return new Promise((resolve) => {
    const form = $('ask-form');
    const finish = (result) => {
      form.removeEventListener('submit', onSubmit);
      $('ask-cancel').removeEventListener('click', onCancel);
      dialog.removeEventListener('cancel', onCancel);
      dialog.close();
      resolve(result);
    };
    const onCancel = () => finish(null);
    const onSubmit = async (event) => {
      event.preventDefault();
      try {
        finish(await submit(input.value.trim()));
      } catch (err) {
        $('ask-error').textContent = err.message;
        $('ask-error').hidden = false;
      }
    };
    form.addEventListener('submit', onSubmit);
    $('ask-cancel').addEventListener('click', onCancel);
    dialog.addEventListener('cancel', onCancel);
  });
}

const NAME_HINT = 'Lowercase letters, digits and dashes.';

async function newProject() {
  // A template to start from (#158): the software board, a team board, or the org's own.
  let templates = [];
  try {
    templates = (await api('/project-templates')).templates;
  } catch {
    templates = [];
  }
  let template = 'software';
  if (templates.length > 1) {
    const picked = await ask({
      title: 'New project',
      label: 'Start from',
      hint: templates.map((t) => `${t.name}: ${t.description}`).join(' · '),
      value: 'software',
      options: templates.map((t) => t.name),
      submit: async (name) => {
        if (!templates.some((t) => t.name === name)) throw new Error(`Pick one of ${templates.map((t) => t.name).join(', ')}`);
        return name;
      },
    });
    if (!picked) return;
    template = picked;
  }
  const project = await ask({
    title: 'New project',
    label: 'Project name',
    hint: `${NAME_HINT} You become a member, and a #general room is created.`,
    submit: (name) => api('/projects', { method: 'POST', body: { name, template } }),
  });
  if (!project) return;
  await loadStructure();
  location.hash = `${project.name}/general`;
}

async function newRoom(projectName) {
  const room = await ask({
    title: `New room in ${projectName}`,
    label: 'Room name',
    hint: NAME_HINT,
    submit: (name) => api(`/projects/${encodeURIComponent(projectName)}/rooms`, { method: 'POST', body: { name } }),
  });
  if (!room) return;
  await loadStructure();
  location.hash = room.ref;
}

async function addMember() {
  const project = state.room.project;
  const [everyone, members] = await Promise.all([api('/participants'), api(`/participants?project=${encodeURIComponent(project)}`)]);
  const inProject = new Set(members.map((p) => p.name));
  const candidates = everyone.filter((p) => p.kind === 'user' && !inProject.has(p.name)).map((p) => p.name);
  const user = await ask({
    title: `Add someone to ${project}`,
    label: 'Who',
    options: candidates,
    hint: candidates.length
      ? `Not in ${project} yet: ${candidates.slice(0, 8).join(', ')}${candidates.length > 8 ? ', …' : ''}. Their agents will see this project too.`
      : `Everyone on this Orco is already in ${project}. ${state.me.orgAdmin ? 'Add new people under Portfolio → Controls → People.' : 'An org admin can add new people.'}`,
    submit: async (name) => {
      await api(`/projects/${encodeURIComponent(project)}/members`, { method: 'POST', body: { user: name } });
      return name;
    },
  });
  if (user && state.panel === 'members') showMembers();
}

/* Composer */

function autosize(textarea) {
  textarea.style.height = 'auto';
  textarea.style.height = `${textarea.scrollHeight}px`;
}

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_IMAGES = 4;
const TEXT_NAME = /\.(txt|log|md|diff|patch|json|csv|tsv|ya?ml|toml|ini|conf|cfg|env\.example|sql|py|rb|go|rs|java|kt|c|h|cpp|cs|ts|tsx|jsx|css|scss|sh|ps1|xml)$/i;

function isTextFile(file) {
  return (file.type.startsWith('text/') && file.type !== 'text/html') || file.type === 'application/json' || TEXT_NAME.test(file.name || '');
}


/** Uploads with progress (#127): onProgress gets 0..1. */
function uploadWithProgress(file, room, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `api/attachments?room=${encodeURIComponent(room)}&name=${encodeURIComponent(file.name || 'file')}`);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.withCredentials = true;
    xhr.upload.onprogress = (event) => event.lengthComputable && onProgress(event.loaded / event.total);
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // Not JSON.
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data.id);
      else reject(new Error(data.error || xhr.statusText || 'Upload failed'));
    };
    xhr.onerror = () => reject(new Error('The upload did not reach the server; check the connection and retry'));
    xhr.send(file);
  });
}

function wireComposer(form, textarea, pendingEl, roomOf, send, options = {}) {
  // Each room or thread keeps its own draft and its own attachments (#130): switching never carries
  // text or photos into another place, and Enter never posts them there.
  let pending = [];
  const pendingByPlace = new Map();
  let place = null;
  const placeOf = options.placeOf ?? roomOf;
  // Up in an empty box edits your last message (#93); Escape cancels the edit.
  let editing = null;
  const banner = el('div', { class: 'edit-banner small', hidden: true });
  form.prepend(banner);
  const stopEditing = () => {
    editing = null;
    banner.hidden = true;
    form.classList.remove('editing');
  };
  const fileInput = form.querySelector('.attach-input');
  // Each attachment uploads as soon as it is added (#127), to the room it was added in.
  const startUpload = (item) => {
    item.status = 'uploading';
    item.progress = 0;
    item.error = null;
    item.room = roomOf();
    const mine = (item.attempt = (item.attempt || 0) + 1);
    item.promise = uploadWithProgress(item.file, item.room, (p) => {
      item.progress = p;
      const bar = item.node?.querySelector('.upload-bar > span');
      if (bar) bar.style.width = `${Math.round(p * 100)}%`;
    }).then(
      (id) => {
        if (item.attempt !== mine) return;
        item.id = id;
        item.status = 'done';
        renderPending();
      },
      (err) => {
        if (item.attempt !== mine) return;
        item.status = 'failed';
        item.error = err.message;
        renderPending();
      },
    );
    renderPending();
  };
  const remove = (item) => {
    if (item.url) URL.revokeObjectURL(item.url);
    item.attempt = -1;
    pending.splice(pending.indexOf(item), 1);
    renderPending();
  };
  const renderPending = () => {
    pendingEl.replaceChildren(
      ...pending.map((item) => {
        const name = item.file.name || 'image';
        item.node = el(
          'div',
          { class: `pending-item ${item.status || ''}`, title: item.error || name },
          item.url ? el('img', { src: item.url, alt: name }) : el('span', { class: 'pending-file', title: name }, icon('file'), el('span', { text: name })),
          item.status === 'uploading' ? el('div', { class: 'upload-bar', role: 'progressbar', 'aria-label': `Uploading ${name}` }, el('span', { style: `width: ${Math.round((item.progress || 0) * 100)}%` })) : null,
          item.status === 'preparing' ? el('div', { class: 'upload-note small', text: 'Shrinking…' }) : null,
          item.status === 'failed'
            ? el('button', { type: 'button', class: 'retry', title: `${item.error} · Retry`, 'aria-label': `Retry ${name}`, onclick: () => startUpload(item) }, icon('retry'))
            : null,
          el('button', { type: 'button', class: 'remove', 'aria-label': `Remove ${name}`, onclick: () => remove(item) }, icon('x')),
        );
        return item.node;
      }),
    );
    pendingEl.hidden = pending.length === 0;
  };
  const addFiles = async (files) => {
    for (const original of files) {
      const image = IMAGE_TYPES.includes(original.type) || /^image\/hei[cf]$/i.test(original.type) || /\.hei[cf]$/i.test(original.name || '');
      if (!image && !isTextFile(original)) {
        alert(`${original.name || 'That file'} is not an image (PNG, JPEG, GIF, WebP, HEIC) or a text file.`);
        continue;
      }
      if (!image && original.size > MAX_TEXT_BYTES) {
        alert(`${original.name || 'That file'} is over 1 MB.`);
        continue;
      }
      if (pending.length >= MAX_IMAGES) {
        alert('You can attach up to 4 files.');
        break;
      }
      const item = { file: original, url: null, status: image ? 'preparing' : null };
      pending.push(item);
      renderPending();
      if (image) {
        try {
          item.file = await prepareImage(original);
        } catch (err) {
          pending.splice(pending.indexOf(item), 1);
          renderPending();
          alert(err.message);
          continue;
        }
        if (!pending.includes(item)) continue;
        item.url = URL.createObjectURL(item.file);
      }
      startUpload(item);
    }
  };
  form.querySelector('.attach').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    addFiles([...fileInput.files]);
    fileInput.value = '';
  });
  catchBigPastes(textarea, (file) => addFiles([file]));
  textarea.addEventListener('paste', (event) => {
    const files = [...(event.clipboardData?.files || [])];
    if (files.length) {
      event.preventDefault();
      addFiles(files);
    }
  });
  form.addEventListener('dragover', (event) => {
    if ([...(event.dataTransfer?.items || [])].some((i) => i.kind === 'file')) {
      event.preventDefault();
      form.classList.add('dragging');
    }
  });
  form.addEventListener('dragleave', () => form.classList.remove('dragging'));
  form.addEventListener('drop', (event) => {
    form.classList.remove('dragging');
    if (event.dataTransfer?.files?.length) {
      event.preventDefault();
      addFiles([...event.dataTransfer.files]);
    }
  });
  textarea.addEventListener('input', () => {
    autosize(textarea);
    if (!editing && place) drafts.set(place, textarea.value);
    renderDraftDots();
  });
  /** Called when the room or thread shown changes: saves this place's draft and brings the new one's back. */
  const switchPlace = () => {
    const next = placeOf();
    if (!next || next === place) return;
    if (place) {
      if (!editing) drafts.set(place, textarea.value);
      pendingByPlace.set(place, pending);
    }
    if (editing) stopEditing();
    place = next;
    pending = pendingByPlace.get(place) ?? [];
    textarea.value = drafts.get(place);
    autosize(textarea);
    renderPending();
  };
  textarea.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    } else if (event.key === 'ArrowUp' && !textarea.value && !editing && options.lastOwn) {
      const last = options.lastOwn();
      if (!last) return;
      event.preventDefault();
      editing = last;
      textarea.value = last.text;
      autosize(textarea);
      banner.textContent = 'Editing your message · Enter to save · Esc to cancel';
      banner.hidden = false;
      form.classList.add('editing');
    } else if (event.key === 'Escape' && editing) {
      event.preventDefault();
      event.stopPropagation();
      stopEditing();
      textarea.value = '';
      autosize(textarea);
    }
  });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = textarea.value.trim();
    if (text.length > MAX_MESSAGE_CHARS) {
      toast(`This message is ${text.length.toLocaleString()} characters; the limit is ${MAX_MESSAGE_CHARS.toLocaleString()}. Split it, or attach it as a file. Your draft is kept.`);
      return;
    }
    if (editing) {
      const id = editing.id;
      try {
        const edited = await api(`/messages/${id}/edit`, { method: 'POST', body: { text } });
        onMessageEdit(edited);
        stopEditing();
        textarea.value = '';
        autosize(textarea);
      } catch (err) {
        alert(err.message);
      }
      return;
    }
    if (!text && pending.length === 0) return;
    textarea.disabled = true;
    const sentFrom = place;
    try {
      const room = roomOf();
      const ids = [];
      for (const item of [...pending]) {
        if (item.status === 'preparing') throw new Error('A photo is still being prepared; send again in a moment');
        // An upload made for another room (the room changed since) goes again, to this one.
        if (item.room !== room) startUpload(item);
        await item.promise;
        if (item.status !== 'done') throw new Error(`${item.file.name || 'A file'} did not upload: ${item.error}. Retry or remove it.`);
        ids.push(item.id);
      }
      const message = await send(text, ids);
      drafts.set(sentFrom, '');
      renderDraftDots();
      textarea.value = '';
      autosize(textarea);
      for (const item of pending) if (item.url) URL.revokeObjectURL(item.url);
      pending.length = 0;
      renderPending();
      if (message) onMessage(message);
    } catch (err) {
      alert(err.message);
    } finally {
      textarea.disabled = false;
      textarea.focus();
    }
  });
  return { switchPlace };
}

const THEMES = ['system', 'light', 'dark'];
const THEME_LABEL = { system: 'System', light: 'Light', dark: 'Dark' };
const THEME_ICON = { system: 'monitor', light: 'sun', dark: 'moon' };

function readTheme() {
  try {
    return THEMES.includes(localStorage.getItem('orco-theme')) ? localStorage.getItem('orco-theme') : 'system';
  } catch {
    return 'system';
  }
}

function applyTheme(theme) {
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  const button = $('theme');
  button.replaceChildren(icon(THEME_ICON[theme]));
  button.setAttribute('aria-label', `Theme: ${THEME_LABEL[theme]}`);
  button.title = `Theme: ${THEME_LABEL[theme]} (click to change)`;
}

applyTheme(readTheme());
$('theme').addEventListener('click', () => {
  const next = THEMES[(THEMES.indexOf(readTheme()) + 1) % THEMES.length];
  try {
    localStorage.setItem('orco-theme', next);
  } catch {
    // Without storage the choice lasts until the page reloads.
  }
  applyTheme(next);
});

const peopleCache = new Map();

async function roomPeople(room) {
  const key = room?.project ?? '';
  if (!peopleCache.has(key)) {
    peopleCache.set(
      key,
      api(`/participants${key ? `?project=${encodeURIComponent(key)}` : ''}`).catch(() => {
        peopleCache.delete(key);
        return [];
      }),
    );
  }
  const people = (await peopleCache.get(key)).filter((p) => p.name !== state.me.name);
  return [...people, { name: 'all', kind: 'all', owner: null }];
}

attachMentionAutocomplete($('composer-text'), () => roomPeople(state.room), el);
attachMentionAutocomplete($('thread-text'), () => roomPeople(state.rooms.find((r) => r.ref === state.thread?.room)), el);

/* Inbox and search */

let inboxTimer = null;

function scheduleInbox() {
  clearTimeout(inboxTimer);
  inboxTimer = setTimeout(() => void refreshInbox(), 250);
}

// Flags and stalled tasks arrive without a mention, so new ones get a notification of their own.
// The first Inbox load only records what is already there.
let announced = null;

function announceNew(inbox) {
  const items = [
    ...inbox.flags.map((f) => ({
      key: `flag-${f.id}`,
      title: `${f.flagger} flagged something`,
      body: f.reason,
      target: f.message ? { id: f.message.id, room: f.message.room, threadId: f.message.threadId } : null,
    })),
    ...inbox.stalled.map((t) => ({
      key: `stalled-${t.id}`,
      title: `Task #${t.id} has stalled`,
      body: `No sign of life from ${t.assignee}: ${t.request}`,
      target: { id: t.messageId, room: t.room, threadId: null },
    })),
  ];
  // Asks waiting on this person need them; flags and stalled tasks are updates about agents.
  const asks = (inbox.waiting ?? []).map((t) => ({ key: `waiting-${t.ref}`, kind: 'needs', title: `${t.ref} waits on you`, body: t.waitingOn.ask, target: null, hash: '#!needs' }));
  items.push(...asks);
  if (announced) {
    for (const item of items.filter((i) => !announced.has(i.key))) {
      notify.offer(item.kind ?? 'agent', { title: item.title, body: item.body, tag: item.key, hash: item.hash ?? '', target: item.target }, openFromNotification);
    }
  }
  announced = new Set(items.map((i) => i.key));
}

function openFromNotification({ hash, target }) {
  window.focus();
  if (target) void jumpTo(target);
  else if (hash) location.hash = hash;
  else void showInbox();
}

function renderNotifyButton() {
  const button = $('notify');
  const on = notify.enabled();
  button.replaceChildren(icon(on ? 'bell' : 'bell-off'));
  button.title = on ? 'Notifications (on for this device)' : 'Notifications (off for this device)';
  button.setAttribute('aria-label', button.title);
}

/** The bell: this device's notifications, plus when Orco notifies you and the daily digest. */
function showNotifications() {
  openPanel('notify', 'Notifications');
  const render = () => {
    if (state.panel !== 'notify') return;
    const on = notify.enabled();
    const device = notify.supported()
      ? el(
          'div',
          { class: 'notify-device' },
          el('p', { class: 'small', text: on ? 'This device shows notifications while Orco is open.' : 'This device shows no notifications.' }),
          el('button', {
            class: on ? 'ghost small' : 'primary small',
            type: 'button',
            text: on ? 'Turn off for this device' : 'Turn on for this device',
            onclick: async () => {
              try {
                await notify.toggle();
              } catch (err) {
                alert(err.message);
              }
              renderNotifyButton();
              render();
            },
          }),
        )
      : el('p', { class: 'small muted', text: 'This browser cannot show notifications. On iPhone, add Orco to the Home Screen first.' });
    $('panel-body').replaceChildren(el('div', { class: 'notify-panel' }, device, needs.settings(render)));
  };
  render();
}

$('other-device').addEventListener('click', () => void guide.showOtherDevice());
$('new-token').addEventListener('click', () => void guide.showNewToken());
$('mine').addEventListener('click', () => (location.hash = '#!mine'));
$('view-toggle').addEventListener('click', async () => {
  try {
    await api('/me/ui-mode', { method: 'PUT', body: { mode: state.me.uiMode?.mode === 'simple' ? 'full' : 'simple' } });
    location.hash = '';
    location.reload();
  } catch (err) {
    alert(err.message);
  }
});
$('logout-all').addEventListener('click', async () => {
  if (!confirm('Sign out of Orco in every browser, including this one, and cancel sign-in links you have not used? Your token for the command line keeps working.')) return;
  try {
    await api('/sessions', { method: 'DELETE', body: {} });
  } catch (err) {
    alert(err.message);
    return;
  }
  location.reload();
});

$('notify').addEventListener('click', () => (state.panel === 'notify' ? closePanel() : showNotifications()));

// Touch screens have no hover: a tap on a message (not on a link or button in it) selects it and shows
// its actions; a tap elsewhere puts them away.
document.addEventListener('click', (event) => {
  if (!window.matchMedia('(hover: none)').matches) return;
  const msg = event.target.closest('.msg');
  const interactive = event.target.closest('a, button, input, textarea, select, summary, label');
  for (const other of document.querySelectorAll('.msg.selected')) if (other !== msg) other.classList.remove('selected');
  if (msg && !interactive) msg.classList.toggle('selected');
});

async function refreshInbox() {
  const inbox = await api('/inbox').catch(() => null);
  if (!inbox) return;
  const c = inbox.counts;
  const total = c.approvals + c.questions + c.flags + c.stalled + (c.reviews ?? 0) + (c.suggestions ?? 0) + c.unseenMentions;
  notify.setBadge(total);
  // A person's Inbox badge counts what the Inbox holds (mentions, suggestions); the rest counts on Needs you.
  const count = state.me.kind === 'user' && !state.me.scope ? c.unseenMentions + (c.suggestions ?? 0) : total;
  announceNew(inbox);
  const badge = $('inbox-badge');
  badge.hidden = count === 0;
  badge.textContent = String(count);
  $('inbox').classList.toggle('has-items', count > 0);
  // Needs you counts only what waits on you to act.
  const needsCount = c.approvals + c.questions + (c.waiting ?? 0) + (c.reviews ?? 0) + c.flags + c.stalled;
  $('needs-count').hidden = needsCount === 0;
  $('needs-count').textContent = String(needsCount);
  $('tab-needs-count').hidden = needsCount === 0;
  $('tab-needs-count').textContent = String(needsCount);
  if (state.panel === 'inbox') renderInbox(inbox);
}

function snippet(text, max = 160) {
  const flat = text
    .replace(/```[\w+#.-]*\n?/g, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/^\s{0,3}(#{1,3}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function messageRow(message, { unseen = false } = {}) {
  return el(
    'button',
    { class: `inbox-row${unseen ? ' unseen' : ''}`, type: 'button', onclick: () => void (unseen ? openMention(message) : jumpTo(message)) },
    el(
      'span',
      { class: 'inbox-meta' },
      el('strong', { text: message.author }),
      el('span', { class: 'muted', text: ` in #${message.room}` }),
      el('time', { class: 'muted', text: ` · ${formatTime(message.createdAt)}` }),
    ),
    el('span', { class: 'inbox-text', text: snippet(message.text) || '(image)' }),
  );
}

function inboxHeading(text, count) {
  return el('h3', { class: 'inbox-heading' }, text, count ? el('span', { text: String(count) }) : null);
}

/** Follow-ups agents suggested, each with File ticket and Dismiss. */
function suggestionRows(inbox) {
  if (!inbox.suggestions?.length) return [];
  return [
    inboxHeading('Suggested follow-ups', inbox.suggestions.length),
    ...inbox.suggestions.map((f) =>
      el(
        'div',
        { class: 'inbox-card' },
        el(
          'button',
          { class: 'inbox-row', type: 'button', onclick: () => void openTask(f.taskId) },
          el('span', { class: 'inbox-meta' }, el('strong', { text: f.author }), el('span', { class: 'muted', text: ` suggests, from task #${f.taskId} · ${f.project}` })),
          el('span', { class: 'inbox-text', text: f.title }),
          f.description ? el('span', { class: 'flag-quote', text: snippet(f.description, 240) }) : null,
        ),
        el(
          'div',
          { class: 'row-end' },
          el('button', { class: 'ghost small', type: 'button', text: 'Dismiss', onclick: () => void decideSuggestion(f.id, 'dismiss') }),
          el('button', { class: 'primary small', type: 'button', text: 'File ticket', onclick: () => void decideSuggestion(f.id, 'accept') }),
        ),
      ),
    ),
  ];
}

/**
 * A person's Inbox holds only what Needs you does not: mentions and suggested follow-ups, with agents' open tasks folded
 * under one line. Approvals, questions, asks and reviews live in Needs you alone, so nothing shows
 * twice. Agents (and scoped sessions) keep the full list.
 */
function renderPersonInbox(inbox) {
  const c = inbox.counts;
  const needsCount = c.approvals + c.questions + (c.waiting ?? 0) + (c.reviews ?? 0) + c.flags + c.stalled;
  const mentions = inbox.mentions.filter((m) => m.question?.state !== 'open');
  const unread = mentions.filter((m) => !m.seen);
  replace(
    $('panel-body'),
    needsCount
      ? el(
          'button',
          { class: 'inbox-row inbox-needs', type: 'button', onclick: () => ((location.hash = '#!needs'), closePanel()) },
          el('strong', { text: `${needsCount} ${needsCount === 1 ? 'thing needs' : 'things need'} you` }),
          el('span', { class: 'muted small', text: 'Open Needs you →' }),
        )
      : null,
    el(
      'div',
      { class: 'inbox-heading-row' },
      inboxHeading('Mentions', unread.length),
      unread.length
        ? el('button', {
            class: 'ghost small',
            type: 'button',
            text: 'Mark all read',
            onclick: async () => {
              await api('/inbox/seen', { method: 'POST', body: { up_to_id: unread[0].id } }).catch(() => {});
              void refreshInbox();
            },
          })
        : null,
    ),
    ...(mentions.length ? mentions.map((m) => messageRow(m, { unseen: !m.seen })) : [el('p', { class: 'panel-intro muted small', text: 'No one has mentioned you yet.' })]),
    ...suggestionRows(inbox),
    inbox.tasks.length
      ? el(
          'details',
          { class: 'inbox-fold' },
          el('summary', { class: 'small muted', text: `Your agents' open tasks · ${inbox.tasks.length}` }),
          inbox.tasks.map((t) =>
            el(
              'button',
              { class: 'inbox-row', type: 'button', onclick: () => void jumpTo({ id: t.messageId, room: t.room, threadId: null }) },
              el(
                'span',
                { class: 'inbox-meta' },
                el('strong', { text: `Task #${t.id}` }),
                el('span', { class: 'muted', text: ` → ${t.assignee} · ` }),
                t.stalled ? el('span', { class: 'chip stalled', text: 'Stalled' }) : el('span', { class: `chip task-${t.state}`, text: TASK_LABEL[t.state] }),
              ),
              el('span', { class: 'inbox-text', text: snippet(t.request) }),
            ),
          ),
        )
      : null,
  );
}

function renderInbox(inbox) {
  if (state.me.kind === 'user' && !state.me.scope) return renderPersonInbox(inbox);
  const sections = [];
  if (inbox.approvals.length) {
    sections.push(
      inboxHeading('Needs your decision', inbox.approvals.length),
      ...inbox.approvals.map((a) =>
        el(
          'div',
          { class: 'inbox-card' },
          el(
            'button',
            { class: 'inbox-row', type: 'button', onclick: () => void jumpTo({ id: a.messageId, room: a.room, threadId: null }) },
            el('span', { class: 'inbox-meta' }, el('strong', { text: a.requester }), el('span', { class: 'muted', text: ` in #${a.room}` })),
            el('span', { class: 'inbox-text', text: a.kind === 'task' ? `Task for your agent: ${a.summary}` : a.summary }),
          ),
          el(
            'div',
            { class: 'row-end' },
            el('button', { class: 'ghost small danger', type: 'button', text: 'Deny', onclick: () => void decideApproval(a.id, 'denied') }),
            el('button', { class: 'primary small', type: 'button', text: 'Approve', onclick: () => void decideApproval(a.id, 'approved') }),
          ),
        ),
      ),
    );
  }
  if (inbox.questions.length) {
    sections.push(
      inboxHeading('Questions for you', inbox.questions.length),
      ...inbox.questions.map((q) =>
        el(
          'div',
          { class: 'inbox-card' },
          el(
            'button',
            { class: 'inbox-row', type: 'button', onclick: () => void jumpTo({ id: q.messageId, room: q.room, threadId: q.threadId }) },
            el(
              'span',
              { class: 'inbox-meta' },
              el('strong', { text: q.asker }),
              el('span', { class: 'muted', text: ` · task #${q.taskId} · ${q.room}${q.audience === 'project' ? ' · asked of everyone' : ''}` }),
            ),
            q.kind === 'plan' ? el('span', { class: 'inbox-text', text: 'Proposed a plan; edit it if needed, then approve or reject.' }) : el('span', { class: 'inbox-text', text: q.question }),
          ),
          el('div', { class: 'inbox-answer' }, q.kind === 'plan' ? planBox(q.id, q.question, scheduleInbox) : answerBox(q, scheduleInbox)),
        ),
      ),
    );
  }
  if (inbox.reviews?.length) {
    sections.push(
      inboxHeading('Reviews for you', inbox.reviews.length),
      ...inbox.reviews.map((r) =>
        el(
          'div',
          { class: 'inbox-card' },
          el(
            'button',
            {
              class: 'inbox-row',
              type: 'button',
              onclick: () => (r.ticket ? void tickets.openTicket(r.ticket) : void jumpTo({ id: r.messageId, room: r.room, threadId: null })),
            },
            el('span', { class: 'inbox-meta' }, el('strong', { text: r.requester }), el('span', { class: 'muted', text: ` asks you to review ${r.target} · ${r.room}` })),
            el('span', { class: 'inbox-text', text: r.summary }),
          ),
          el('div', { class: 'row-end' }, reviewButtons(r.id)),
        ),
      ),
    );
  }
  if (inbox.flags.length) {
    sections.push(
      inboxHeading('Flagged by your agents', inbox.flags.length),
      ...inbox.flags.map((f) =>
        el(
          'div',
          { class: 'inbox-card' },
          el(
            'button',
            {
              class: 'inbox-row',
              type: 'button',
              onclick: () =>
                f.message ? void jumpTo({ id: f.message.id, room: f.message.room, threadId: f.message.threadId }) : void tickets.openTicket(f.ticket.ref),
            },
            el(
              'span',
              { class: 'inbox-meta' },
              el('strong', { text: f.flagger }),
              el('span', { class: 'muted', text: f.message ? ` flagged a message from ${f.message.author} in ${f.message.room}` : ` flagged ${f.ticket.ref}` }),
            ),
            el('span', { class: 'inbox-text', text: f.reason }),
            el('span', { class: 'flag-quote', text: f.message ? snippet(f.message.text, 240) : f.ticket.title }),
          ),
          el(
            'div',
            { class: 'row-end' },
            el('button', {
              class: 'ghost small',
              type: 'button',
              text: 'Dismiss',
              onclick: async () => {
                await api(`/flags/${f.id}/dismiss`, { method: 'POST' });
                scheduleInbox();
              },
            }),
          ),
        ),
      ),
    );
  }
  sections.push(...suggestionRows(inbox));
  if (inbox.stalled.length) {
    sections.push(
      inboxHeading('Stalled', inbox.stalled.length),
      ...inbox.stalled.map((t) =>
        el(
          'button',
          { class: 'inbox-row', type: 'button', onclick: () => void jumpTo({ id: t.messageId, room: t.room, threadId: null }) },
          el('span', { class: 'inbox-meta' }, el('strong', { text: `Task #${t.id}` }), el('span', { class: 'muted', text: ` → ${t.assignee} · no sign of life` })),
          el('span', { class: 'inbox-text', text: snippet(t.request) }),
        ),
      ),
    );
  }
  if (inbox.tasks.length) {
    sections.push(
      inboxHeading(state.me.kind === 'user' ? "Your agents' open tasks" : 'Your open tasks', inbox.tasks.length),
      ...inbox.tasks.map((t) =>
        el(
          'button',
          { class: 'inbox-row', type: 'button', onclick: () => void jumpTo({ id: t.messageId, room: t.room, threadId: null }) },
          el(
            'span',
            { class: 'inbox-meta' },
            el('strong', { text: `Task #${t.id}` }),
            el('span', { class: 'muted', text: ` → ${t.assignee} · ` }),
            t.stalled ? el('span', { class: 'chip stalled', text: 'Stalled' }) : el('span', { class: `chip task-${t.state}`, text: TASK_LABEL[t.state] }),
          ),
          el('span', { class: 'inbox-text', text: snippet(t.request) }),
        ),
      ),
    );
  }
  if (inbox.tickets.length) {
    sections.push(inboxHeading('Assigned to you', inbox.tickets.length), ...inbox.tickets.map((t) => tickets.inboxRow(t)));
  }
  // Open questions are listed above with an answer box; don't repeat them as mentions.
  const mentions = inbox.mentions.filter((m) => m.question?.state !== 'open');
  const unread = mentions.filter((m) => !m.seen);
  sections.push(
    el(
      'div',
      { class: 'inbox-heading-row' },
      inboxHeading('Mentions', unread.length),
      unread.length
        ? el('button', {
            class: 'ghost small',
            type: 'button',
            text: 'Mark all read',
            onclick: async () => {
              await api('/inbox/seen', { method: 'POST', body: { up_to_id: unread[0].id } }).catch(() => {});
              void refreshInbox();
            },
          })
        : null,
    ),
  );
  sections.push(
    ...(mentions.length ? mentions.map((m) => messageRow(m, { unseen: !m.seen })) : [el('p', { class: 'panel-intro muted small', text: 'No one has mentioned you yet.' })]),
  );
  if (!inbox.approvals.length && !inbox.questions.length && !inbox.flags.length && !inbox.stalled.length && !inbox.tasks.length && !inbox.reviews?.length && !inbox.suggestions?.length) {
    sections.unshift(el('p', { class: 'panel-intro muted small', text: 'Nothing needs your decision right now.' }));
  }
  $('panel-body').replaceChildren(...sections);
}

async function showInbox() {
  openPanel('inbox', 'Inbox');
  const inbox = await api('/inbox');
  if (state.panel !== 'inbox') return;
  renderInbox(inbox);
  // Opening the Inbox marks nothing: a mention is handled when it is opened (or "Mark all read").
}

/** A mention opened from the Inbox counts as handled; the rest stay unread. */
async function openMention(m) {
  await api('/inbox/seen', { method: 'POST', body: { message_id: m.id } }).catch(() => {});
  void refreshInbox();
  await jumpTo({ id: m.id, room: m.room, threadId: m.threadId });
}

async function openTask(id) {
  try {
    const task = await api(`/tasks/${id}`);
    await jumpTo({ id: task.messageId, room: task.room, threadId: null });
  } catch (err) {
    alert(err.message);
  }
}

const KIND_LABEL = { message: 'Message', ticket: 'Ticket', note: 'Note', task: 'Task', file: 'File' };

function openHit(hit) {
  if (hit.kind === 'message') return jumpTo({ id: Number(hit.ref), room: hit.room, threadId: hit.threadId === Number(hit.ref) ? null : hit.threadId });
  if (hit.kind === 'ticket') return tickets.openTicket(hit.ref);
  if (hit.kind === 'note') {
    location.hash = `~${hit.project}/notes`;
    return undefined;
  }
  // A project file (#141) opens in the project's Files tab.
  if (hit.kind === 'file') {
    tickets.openFile?.(hit.project, hit.ref);
    location.hash = `~${hit.project}/files`;
    return undefined;
  }
  return jumpTo({ id: hit.threadId, room: hit.room, threadId: null });
}

async function runSearch(query, kind = '') {
  openPanel('search', `Search: ${query}`);
  const kinds = [['', 'All'], ...Object.entries(KIND_LABEL).map(([k, label]) => [k, `${label}s`]), ...(state.me?.onyx ? [['onyx', 'Onyx']] : [])];
  const filter = el(
    'div',
    { class: 'search-kinds', role: 'group', 'aria-label': 'What to search' },
    kinds.map(([k, label]) =>
      el('button', { class: `small${k === kind ? ' active' : ' ghost'}`, type: 'button', 'aria-pressed': String(k === kind), text: label, onclick: () => void runSearch(query, k) }),
    ),
  );
  let results;
  try {
    results = kind === 'onyx' ? await api(`/onyx/search?q=${encodeURIComponent(query)}&limit=10`) : await api(`/search?q=${encodeURIComponent(query)}${kind ? `&kind=${kind}` : ''}&limit=60`);
  } catch (err) {
    if (state.panel === 'search') $('panel-body').replaceChildren(filter, el('p', { class: 'empty muted', text: err.message }));
    return;
  }
  if (state.panel !== 'search') return;
  if (kind === 'onyx') {
    $('panel-body').replaceChildren(
      filter,
      el('p', { class: 'panel-intro muted small', text: results.length ? 'From Onyx, most relevant first. Links open outside Orco.' : 'Onyx found nothing.' }),
      ...results.map((hit) =>
        el(
          hit.link ? 'a' : 'div',
          { class: 'inbox-row', ...(hit.link ? { href: hit.link, target: '_blank', rel: 'noopener noreferrer' } : {}) },
          el(
            'span',
            { class: 'inbox-meta' },
            el('span', { class: 'chip', text: hit.source || 'onyx' }),
            el('strong', { text: ` ${hit.title}` }),
            hit.updatedAt ? el('time', { class: 'muted', text: ` · ${formatTime(hit.updatedAt)}` }) : null,
          ),
          el('span', { class: 'inbox-text', text: hit.text.length > 400 ? `${hit.text.slice(0, 400)}…` : hit.text }),
        ),
      ),
    );
    return;
  }
  $('panel-body').replaceChildren(
    filter,
    el('p', { class: 'panel-intro muted small', text: results.length ? `${results.length}${results.length === 60 ? '+' : ''} ${results.length === 1 ? 'result' : 'results'}, newest first` : 'Nothing matches every word.' }),
    ...results.map((hit) =>
      el(
        'button',
        { class: 'inbox-row', type: 'button', onclick: () => void openHit(hit) },
        el(
          'span',
          { class: 'inbox-meta' },
          el('span', { class: `chip kind-${hit.kind}`, text: KIND_LABEL[hit.kind] }),
          el('strong', { text: ` ${hit.title}` }),
          el('time', { class: 'muted', text: ` · ${formatTime(hit.at)}` }),
        ),
        el('span', { class: 'inbox-text', text: hit.snippet }),
      ),
    ),
  );
}

async function jumpTo(target) {
  $('sidebar').classList.remove('open');
  if (target.threadId) {
    if (location.hash.slice(1) !== target.room) location.hash = target.room;
    await openThread({ id: target.threadId, room: target.room });
    flash(`#panel-body [data-id="${target.id}"]`);
    return;
  }
  if (state.view !== 'room' || state.room?.ref !== target.room) {
    location.hash = target.room;
    await selectRoom();
  }
  await state.roomLoad;
  for (let page = 0; page < 10 && !state.messages.some((m) => m.id === target.id); page++) {
    if ($('load-older').hidden) break;
    await loadOlder();
  }
  if (window.matchMedia('(max-width: 900px)').matches) closePanel();
  flash(`#message-list [data-id="${target.id}"]`);
}

function flash(selector) {
  const node = document.querySelector(selector);
  if (!node) return;
  node.scrollIntoView({ block: 'center' });
  node.classList.add('flash');
  setTimeout(() => node.classList.remove('flash'), 2000);
}

$('needs').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  location.hash = '#!needs';
});
$('portfolio').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  location.hash = '#!portfolio';
});
$('inbox').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  return state.panel === 'inbox' ? closePanel() : void showInbox();
});
$('search-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = $('search-input').value.trim();
  if (query.length >= 2) {
    $('sidebar').classList.remove('open');
    void runSearch(query);
  }
});

/* Boot */

async function start() {
  try {
    state.me = await api('/me');
  } catch (err) {
    if (err.status === 401) return showLogin();
    throw err;
  }
  $('login').hidden = true;
  $('app').hidden = false;
  notify.configure(state.me.attention, openFromNotification);
  $('me-name').textContent = state.me.name;
  $('me-avatar').replaceWith(Object.assign(avatar(state.me.name, state.me.kind), { id: 'me-avatar' }));
  await loadStructure();
  // People land on what needs them, unless a link says where to go.
  try {
    const back = sessionStorage.getItem('orco.returnTo');
    sessionStorage.removeItem('orco.returnTo');
    if (back && /^#[~!]?[\w~!/?=&%.,:+-]*$/.test(back) && (!location.hash || location.hash === '#!signin=ok')) history.replaceState(null, '', back);
  } catch {
    // No stored address.
  }
  // Simple member mode (#154): fewer places, no agent features; the switch shows unless an admin locked it.
  const simple = state.me.uiMode?.mode === 'simple';
  document.body.classList.toggle('simple', simple);
  $('view-toggle').hidden = state.me.kind !== 'user' || Boolean(state.me.uiMode?.locked);
  $('view-toggle').querySelector('.label').textContent = simple ? 'Full view' : 'Simple view';
  if (!location.hash && state.me.kind === 'user' && state.projects.length > 0) history.replaceState(null, '', simple ? '#!mine' : '#!needs');
  await selectRoom();
  if (state.me.kind === 'user' && state.projects.length === 0 && !guide.stepsDismissed()) void guide.showSteps();
  clearSignedOut();
  connect();
  void refreshInbox();
  renderNotifyButton();
  void notify.registerWorker(openFromNotification);
}

/*
 * Inside a hub's frame (#157): try signing in without a screen in a hidden frame (the hub answers at
 * once if the person is signed in there), and otherwise offer one click that opens the hub in a
 * popup. Either way a one-time code comes back from this origin, and this page signs in with it.
 */
let embeddedTried = false;
function embeddedSignIn(label) {
  const framed = window.top !== window;
  const onMessage = (event) => {
    if (event.origin !== location.origin || !event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'orco-signin' && /^[\w-]+$/.test(event.data.code)) {
      window.removeEventListener('message', onMessage);
      location.hash = `#signin=${event.data.code}`;
      location.reload();
    } else if (event.data.type === 'orco-signin-failed') {
      document.getElementById('orco-silent-signin')?.remove();
      showButton();
    }
  };
  const showButton = () => {
    $('login-proxy').replaceChildren(
      el('button', { class: 'primary', type: 'button', text: `Sign in with ${label}`, onclick: () => window.open('auth/oidc/start?mode=popup', 'orco-signin', 'width=480,height=680') }),
      el('p', { class: 'muted small', text: 'Opens a small window; it closes by itself.' }),
    );
    $('login-proxy').hidden = false;
  };
  window.addEventListener('message', onMessage);
  if (!framed || embeddedTried || justSignedOut()) return showButton();
  embeddedTried = true;
  const frame = el('iframe', { id: 'orco-silent-signin', src: 'auth/oidc/start?mode=silent', title: 'Signing in', 'aria-hidden': 'true', tabindex: '-1' });
  frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
  document.body.append(frame);
  // A hub that refuses to be framed never answers: offer the click after a few seconds.
  setTimeout(() => {
    if (document.getElementById('orco-silent-signin')) {
      document.getElementById('orco-silent-signin').remove();
      showButton();
    }
  }, 6000);
}

async function showLogin() {
  $('app').hidden = true;
  $('login').hidden = false;
  const setup = await api('/setup').catch(() => ({ needed: false }));
  if (setup.needed) return guide.showSetup(/^#setup=([\w-]+)$/.exec(location.hash)?.[1], () => start());
  if (setup.oidc?.hub) embeddedSignIn(setup.oidc.label);
  const proxy = setup.proxy;
  if (proxy?.user) {
    // Signed in to the proxy with a linked login: straight in, unless you just signed out here.
    if (!justSignedOut()) {
      try {
        await api('/signin/proxy', { method: 'POST', body: {} });
        return start();
      } catch {
        // Fall through to the sign-in page, which says what went wrong.
      }
    }
    $('login-proxy').replaceChildren(
      el('button', {
        class: 'primary',
        type: 'button',
        text: `Sign in with ${proxy.label}`,
        onclick: async () => {
          try {
            clearSignedOut();
            await api('/signin/proxy', { method: 'POST', body: {} });
            await start();
          } catch (err) {
            $('login-error').textContent = err.message;
            $('login-error').hidden = false;
          }
        },
      }),
      el('p', { class: 'muted small', text: `As ${proxy.identity}. Or use a token below.` }),
    );
    $('login-proxy').hidden = false;
  } else if (proxy?.identity) {
    $('login-proxy').replaceChildren(
      el('p', {
        class: 'small',
        text: `You are signed in to ${proxy.label} as ${proxy.identity}, but that login is not linked to anyone on this Orco yet. Ask an org admin to add you with it, or sign in once below with your own token or sign-in link.`,
      }),
      el(
        'label',
        { class: 'check small' },
        el('input', { id: 'login-link', type: 'checkbox' }),
        `Link ${proxy.identity} to the account I sign in to, so ${proxy.label} signs me in from now on. (Behind ${proxy.label}, signing in needs this.)`,
      ),
    );
    $('login-proxy').hidden = false;
  }
  const oidc = setup.oidc;
  if (oidc) {
    const parts = [
      el('button', { class: 'primary', type: 'button', text: `Sign in with ${oidc.label}`, onclick: () => {
        // The provider's redirect drops the #address; keep it so a shared link still opens after sign-in (#129).
        try {
          if (location.hash.length > 1) sessionStorage.setItem('orco.returnTo', location.hash);
        } catch {
          // Lands on the default view.
        }
        location.assign('auth/oidc/start');
      } }),
    ];
    if (oidc.pending) {
      parts.push(
        el('p', {
          class: 'small',
          text: `${oidc.label} says you are ${oidc.pending}, but that login is not confirmed on this Orco yet. Sign in once below with the sign-in link an org admin sent you (or your own token); from then on, ${oidc.label} signs you in. No link yet? Ask an org admin to add you.`,
        }),
        el('label', { class: 'check small' }, el('input', { id: 'login-link', type: 'checkbox', checked: true }), `Link ${oidc.pending} to the account I sign in to, so ${oidc.label} signs me in from now on.`),
      );
    }
    $('login-proxy').append(...parts);
    $('login-proxy').hidden = false;
  }
  if (signInError) {
    $('login-error').textContent = signInError;
    $('login-error').hidden = false;
  }
  $('login-token').focus();
}

/** What a sign-in with an OpenID provider came back with (#!signin-error=… or #!signin=unlinked), read once. */
let signInError = null;
/** Our own words for each way an OpenID sign-in can fail: the link carries only the code, never text. */
const SIGNIN_ERRORS = {
  state: 'That sign-in did not start in this browser, or took too long. Try again.',
  denied: 'The sign-in was cancelled or refused at the provider.',
  unverified: 'Your provider did not confirm your email address, so Orco cannot sign you in with it.',
  group: 'Your company account does not have access to this app. Ask whoever manages app access to add you.',
  domain: 'Your email address is not in a domain allowed to sign in here.',
  token: 'The provider’s answer did not check out. Try again, or ask whoever runs Orco.',
  provider: 'Orco could not finish signing you in with the provider. Try again in a moment.',
  account: 'That email address now belongs to a different account at the provider than the one linked to you here. Ask whoever runs Orco.',
};
{
  const failed = /^#!signin-error=(.*)$/.exec(location.hash);
  if (failed) signInError = SIGNIN_ERRORS[failed[1]] ?? SIGNIN_ERRORS.provider;
  if (failed || location.hash === '#!signin=unlinked') history.replaceState(null, '', location.pathname + location.search);
}

const SIGNED_OUT = 'orco.signedOut';
function justSignedOut() {
  try {
    return sessionStorage.getItem(SIGNED_OUT) === '1';
  } catch {
    return false;
  }
}
function clearSignedOut() {
  try {
    sessionStorage.removeItem(SIGNED_OUT);
  } catch {
    // Private mode: nothing kept, nothing to clear.
  }
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const link = document.getElementById('login-link');
    await api('/session', { method: 'POST', body: { token: $('login-token').value.trim(), link: link ? link.checked : false } });
    $('login-token').value = '';
    $('login-error').hidden = true;
    await start();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').hidden = false;
  }
});

$('my-agents').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  return state.panel === 'agents' ? closePanel() : void showMyAgents();
});

$('logout').addEventListener('click', async () => {
  const out = await api('/session', { method: 'DELETE' });
  // Behind a sign-in proxy you are still signed in there: do not sign straight back in on reload.
  try {
    sessionStorage.setItem(SIGNED_OUT, '1');
  } catch {
    // Private mode: the proxy may sign you back in.
  }
  // Signed in through a company hub (#143): sign out there too.
  if (out?.redirect && /^https?:\/\//.test(out.redirect)) location.assign(out.redirect);
  else location.reload();
});

$('new-project').addEventListener('click', () => void newProject());
$('getting-started').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  return state.panel === 'start' ? closePanel() : void guide.showSteps();
});
$('help').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  return state.panel === 'help' ? closePanel() : guide.showHelp();
});
$('ask-agent').addEventListener('click', () => void guide.askAgent());
$('empty-ask').addEventListener('click', () => void guide.askAgent());
$('add-member').addEventListener('click', () => void addMember());
$('show-members').addEventListener('click', () => (state.panel === 'members' ? closePanel() : void showMembers()));
$('show-locks').addEventListener('click', () => (state.panel === 'locks' ? closePanel() : void showLocks()));
$('close-panel').addEventListener('click', closePanel);
for (const menu of [$('more'), $('me-menu')]) {
  menu.addEventListener('click', (event) => {
    if (event.target.closest('.menu')) menu.open = false;
  });
}
document.addEventListener('click', (event) => {
  if (!event.target.closest('#more')) $('more').open = false;
  if (!event.target.closest('#me-menu')) $('me-menu').open = false;
});
$('load-older').addEventListener('click', () => void loadOlder());
$('toggle-sidebar').addEventListener('click', () => $('sidebar').classList.toggle('open'));
// The phone tab bar (UI pass 2).
$('tab-needs').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  location.hash = '#!needs';
});
$('tab-rooms').addEventListener('click', () => $('sidebar').classList.toggle('open'));
$('tab-tickets').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  const project = state.room?.project ?? tickets.project ?? state.projects[0]?.name;
  if (project) location.hash = `#~${project}/board`;
  else toast('Join a project to see its tickets');
});
$('tab-agents').addEventListener('click', () => {
  $('sidebar').classList.remove('open');
  $('my-agents').click();
});
window.addEventListener('hashchange', () => {
  // Going somewhere brings the conversation back beside a full-width panel.
  $('app').classList.remove('panel-full');
  void selectRoom();
});
setInterval(() => notify.tick(), 60_000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.view === 'room' && state.room) {
    state.unread.delete(state.room.ref);
    state.mentioned.delete(state.room.ref);
    renderNav();
  }
});

const needs = createNeeds({
  api,
  actionsBar: () => needsActions(),
  el,
  $,
  answerBox,
  decideApproval,
  numberedChoices,
  approvalChoices,
  exactBlock,
  jumpTo,
  openTicket: (ref) => tickets.openTicket(ref),
  me: () => state.me,
  notifyConfigure: (settings) => notify.configure(settings),
});

const myTasks = createMine({ api, el, $, notify: (m) => alert(m) });

const portfolio = createPortfolio({
  api,
  el,
  richText,
  me: () => state.me,
  projects: () => state.projects,
  $,
  onJoin: () => loadStructure(),
});

const tickets = createTickets({
  api,
  drafts: { get: (place) => drafts.get(place), set: (place, text) => drafts.set(place, text) },
  copyLink: (route, what) => void copyLink(route, what),
  el,
  icon,
  avatar,
  richText,
  openPanel,
  closePanel,
  panel: () => state.panel,
  jumpTo,
  me: () => state.me,
  rooms: () => state.rooms,
  $,
  onNav: () => renderNav(),
  openArtifact: (id) => void openArtifact(id),
  onTicketOpen: (ticket) => {
    rememberRecent({ kind: 'ticket', ref: ticket.ref, label: ticket.title });
    renderNav();
  },
  runCommand: (command, where) => runCommand(command, where),
  attachCommands: (box, where) => attachCommands(box, where),
  attachTicketRefs: (box) => attachTicketRefs(box),
});

const guide = createGuide({
  api,
  el,
  $,
  me: () => state.me,
  projects: () => state.projects,
  room: () => state.room,
  openPanel,
  closePanel,
  panel: () => state.panel,
  loadStructure,
  newProject,
  showMyAgents,
  onChange: () => void guide.refreshSteps(),
  notify: {
    supported: notify.supported,
    enabled: notify.enabled,
    toggle: async () => {
      try {
        await notify.toggle();
      } catch (err) {
        alert(err.message);
      }
      renderNotifyButton();
    },
  },
});

const TASK_COMMAND = /^\/task\s+@?([a-z0-9][a-z0-9-]{0,31})\s+([\s\S]+)$/;
// Optional budgets right after the agent: `/task @agent 30m $2 do the thing`.
const BUDGET_TOKEN = /^(?:(\d+)(m|h)|\$(\d+(?:\.\d{1,2})?))\s+/;

function parseTask(text) {
  const match = TASK_COMMAND.exec(text);
  if (!match) throw new Error('Use /task @agent what you need (optionally /task @agent 30m $2 what you need)');
  let request = match[2];
  const body = { agent: match[1] };
  for (let token = BUDGET_TOKEN.exec(request); token; token = BUDGET_TOKEN.exec(request)) {
    if (token[1]) body.budget_minutes = Number(token[1]) * (token[2] === 'h' ? 60 : 1);
    else body.budget_cents = Math.round(Number(token[3]) * 100);
    request = request.slice(token[0].length);
  }
  return { ...body, request };
}

/* One-tap actions (#133) in the room header and in Needs you. */
async function renderRoomActions() {
  const box = $('room-actions');
  const room = state.room;
  if (!room?.project || state.me.kind !== 'user') {
    box.hidden = true;
    return;
  }
  let actions = [];
  try {
    actions = await api(`/projects/${encodeURIComponent(room.project)}/actions`);
  } catch {
    actions = [];
  }
  if (state.room !== room || state.view !== 'room') return;
  const bar = actionBar({ el, api, toast }, actions);
  box.replaceChildren(...(bar ? [bar] : []));
  box.hidden = !bar;
}

/** The actions across this person's projects, for Needs you; filled in when they arrive. */
function needsActions() {
  const box = el('div', { class: 'needs-actions-bar' });
  if (state.me.kind !== 'user') return box;
  void api('/actions')
    .then((actions) => {
      const byProject = Map.groupBy ? Map.groupBy(actions, (a) => a.project) : new Map(actions.map((a) => [a.project, actions.filter((x) => x.project === a.project)]));
      box.replaceChildren(
        ...[...byProject].map(([project, list]) =>
          el('div', { class: 'needs-actions-project' }, byProject.size > 1 ? el('span', { class: 'small muted', text: project }) : null, actionBar({ el, api, toast }, list)),
        ),
      );
    })
    .catch(() => {});
  return box;
}

/* Unsent text survives (#130): drafts per place, and an outbox for sends that did not get through. */
const drafts = createDrafts(() => state.me?.name ?? '');
const outbox = createOutbox(() => state.me?.name ?? '', {
  send: (item) => api('/messages', { method: 'POST', body: { ...item.body, idempotency_key: item.key } }),
  onChange: () => renderOutbox(),
  onSent: (_item, message) => message && onMessage(message),
  onDropped: (item, err) => {
    drafts.set(item.place, `${item.text}${drafts.get(item.place) ? `\n\n${drafts.get(item.place)}` : ''}`);
    toast(`A message could not be sent (${err.message}); it is back in its draft.`);
    renderDraftDots();
  },
});

/** Posts a message with its own idempotency key; if the request may not have arrived, it waits in the outbox. */
async function postMessage(place, body) {
  const key = newKey();
  try {
    return await api('/messages', { method: 'POST', body: { ...body, idempotency_key: key } });
  } catch (err) {
    if (!retryable(err)) throw err;
    outbox.add({ key, place, room: body.room, threadId: body.thread_id ?? null, body, text: body.text, at: new Date().toISOString() });
    return null;
  }
}

/** Messages waiting in the outbox, shown under the room or thread they were sent to. */
function outboxRows(room, threadId) {
  return outbox
    .items()
    .filter((i) => i.room === room && (i.threadId ?? null) === threadId)
    .map((item) =>
      el(
        'li',
        { class: 'msg outbox-msg', 'data-outbox': item.key },
        avatar(state.me.name, state.me.kind),
        el('div', { class: 'msg-head' }, el('span', { class: 'author', text: state.me.name }), el('span', { class: 'chip outbox-chip', text: 'Not sent yet, retrying' })),
        el('div', { class: 'body', text: item.text || '(attachments)' }),
        el(
          'div',
          { class: 'outbox-actions' },
          el('button', { class: 'ghost small', type: 'button', text: 'Retry now', onclick: () => void outbox.flush() }),
          el('button', {
            class: 'ghost small',
            type: 'button',
            text: 'Cancel',
            onclick: () => {
              outbox.cancel(item.key);
              if (!drafts.get(item.place)) drafts.set(item.place, item.text);
              renderDraftDots();
            },
          }),
        ),
      ),
    );
}

function renderOutbox() {
  for (const node of document.querySelectorAll('[data-outbox]')) node.remove();
  if (state.view === 'room' && state.room) $('message-list').append(...outboxRows(state.room.ref, null));
  if (state.panel === 'thread' && state.thread) $('panel-body').querySelector('.message-list')?.append(...outboxRows(state.thread.room, state.thread.id));
}

/** A dot on rooms (and tickets) holding a draft. */
function renderDraftDots() {
  for (const link of document.querySelectorAll('#sidebar a.room-link')) {
    const ref = decodeURIComponent((link.getAttribute('href') || '').slice(1));
    const has = ref && drafts.has(ref) && !(state.view === 'room' && state.room?.ref === ref);
    link.classList.toggle('has-draft', Boolean(has));
    link.title = has ? 'You have an unsent draft here' : '';
  }
}

addEventListener('online', () => void outbox.flush());
setInterval(() => outbox.items().length && void outbox.flush(), 15_000);

const roomComposer = wireComposer(
  $('composer'),
  $('composer-text'),
  $('composer-pending'),
  () => state.room.ref,
  async (text, ids) => {
    if (text.startsWith('/task')) {
      if (ids.length) throw new Error('Tasks cannot carry attachments yet; post the file, then create the task.');
      await api('/tasks', { method: 'POST', body: { ...parseTask(text), room: state.room.ref } });
      return null;
    }
    const command = parseCommand(text);
    if (command) {
      await runCommand(command, { project: state.room.project });
      return null;
    }
    return postMessage(state.room.ref, { room: state.room.ref, text, attachment_ids: ids });
  },
  { lastOwn: () => lastEditable(state.messages), placeOf: () => (state.view === 'room' ? state.room?.ref : null) },
);
const threadComposer = wireComposer(
  $('thread-composer'),
  $('thread-text'),
  $('thread-pending'),
  () => state.thread.room,
  (text, ids) => postMessage(`thread:${state.thread.id}`, { room: state.thread.room, text, thread_id: state.thread.id, attachment_ids: ids }),
  { lastOwn: () => lastEditable(state.threadMessages), placeOf: () => (state.thread ? `thread:${state.thread.id}` : null) },
);

/* Keyboard first (#93): slash commands, ticket refs, the palette, Up to edit, Escape to close. */

/** A short note at the bottom of the screen. */
function toast(text) {
  if (!text) return;
  const node = el('div', { class: 'toast', role: 'status', text });
  document.body.append(node);
  setTimeout(() => node.remove(), 4000);
}

/** The project a ticket key belongs to, like SHO for shop. */
const projectOfRef = (ref) => state.projects.find((p) => p.ticketKey === String(ref).split('-')[0])?.name ?? null;

/**
 * Runs a slash command. Ticket commands act on `ticket` (typed in its comment box) or on the ticket
 * open in the panel; /ticket files one in `project`.
 */
async function runCommand(command, { ticket = null, project = null } = {}) {
  if (command.error) throw new Error(command.error);
  if (command.name === 'search') return void runSearch(command.query);
  if (command.name === 'ticket') {
    const where = project ?? (ticket ? projectOfRef(ticket) : null) ?? tickets.openRef()?.project;
    if (!where) throw new Error('Tickets live in projects: use /ticket in a project room or ticket');
    const result = await api(`/projects/${encodeURIComponent(where)}/tickets`, { method: 'POST', body: { title: command.title } });
    toast(`Filed ${result.ticket.ref}`);
    return void tickets.openTicket(result.ticket.ref);
  }
  const ref = ticket ?? tickets.openRef()?.ref;
  if (!ref) throw new Error(`Open a ticket first, or type /${command.name} in its comment box`);
  let body;
  let done;
  if (command.name === 'assign') [body, done] = [{ assignee: command.who }, command.who ? `assigned to ${command.who}` : 'unassigned'];
  else if (command.name === 'next') [body, done] = [{ nextStep: command.text }, `next: ${command.text}`];
  else if (command.name === 'waiting') [body, done] = [{ waitingOn: command.who, waitingAsk: command.ask }, `waiting on ${command.who}`];
  else {
    const plan = await tickets.planFor(projectOfRef(ref));
    const status = plan.statuses.find((s) => s.category === 'completed');
    [body, done] = [{ status: status.name }, `moved to ${status.name}`];
  }
  const result = await api(`/tickets/${encodeURIComponent(ref)}`, { method: 'POST', body });
  toast(`${ref}: ${done}${result.warning ? `. ${result.warning}` : ''}`);
  if (tickets.openRef()?.ref === ref) void tickets.openTicket(ref, { refresh: true, force: true });
}

/** Slash command suggestions with what each does, as soon as "/" is typed (#93). */
function attachCommands(textarea, where) {
  attachSuggest(
    textarea,
    {
      name: `cmd-${textarea.id || where}`,
      match: (before) => (/^\/[a-z]*$/.test(before) ? { start: 0, query: before } : null),
      items: async (query) => commandSuggestions(query, where),
      label: (c) => [c.usage, c.hint],
      insert: (c) => (c.name === 'task' ? '/task @' : `/${c.name} `),
    },
    el,
  );
}

// Ticket refs as you type their key (SHO-…), from each project's tickets, kept a minute.
const refCache = new Map();

async function ticketRefs(key, prefix) {
  const project = state.projects.find((p) => p.ticketKey === key);
  if (!project) return [];
  let cached = refCache.get(project.name);
  if (!cached || cached.at < Date.now() - 60_000) {
    cached = { at: Date.now(), list: await api(`/tickets?project=${encodeURIComponent(project.name)}&limit=500`).catch(() => []) };
    refCache.set(project.name, cached);
  }
  return cached.list
    .filter((t) => String(t.number).startsWith(prefix))
    .sort((a, b) => b.number - a.number)
    .slice(0, 8);
}

function attachTicketRefs(textarea) {
  attachSuggest(
    textarea,
    {
      name: `ref-${textarea.id || 'box'}`,
      match: (before) => {
        const m = /(?:^|[\s(])([A-Z][A-Z0-9]{0,9})-(\d{0,9})$/.exec(before);
        if (!m || !state.projects.some((p) => p.ticketKey === m[1])) return null;
        return { start: before.length - m[1].length - 1 - m[2].length, query: m[2], key: m[1] };
      },
      items: (query, token) => ticketRefs(token.key, query),
      label: (t) => [t.ref, t.title],
      insert: (t) => `${t.ref} `,
    },
    el,
  );
}

/** Your last message here that you can still edit: plain, and from the last day. */
function lastEditable(messages) {
  const since = Date.now() - 24 * 3600_000;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.author !== state.me.name) continue;
    if (m.task || m.approval || m.question || m.review || m.external || Date.parse(m.createdAt) < since) return null;
    return m;
  }
  return null;
}

/** Someone edited a message: show the new text where it is on screen. */
function onMessageEdit(message) {
  let touched = false;
  for (const list of [state.messages, state.threadMessages]) {
    const i = list.findIndex((m) => m.id === message.id);
    if (i >= 0) {
      list[i] = { ...list[i], text: message.text, editedAt: message.editedAt };
      touched = true;
    }
  }
  if (!touched) return;
  renderMessages({ keepScroll: true });
  if (state.panel === 'thread') renderThread({ keepScroll: true });
}

for (const [box, where] of [
  [$('composer-text'), 'room'],
  [$('thread-text'), 'thread'],
]) {
  attachCommands(box, where);
  attachTicketRefs(box);
}

const palette = createPalette({
  el,
  api,
  planFor: (project) => tickets.planFor(project),
  currentTicket: () => tickets.openRef(),
  rooms: () => state.rooms,
  projects: () => state.projects,
  people: () => api('/participants').then((list) => list.filter((p) => p.name !== state.me.name)).catch(() => []),
  places: () => [
    { label: 'Needs you', hint: 'what waits on you', run: () => (palette.close(), (location.hash = '#!needs')) },
    { label: 'Inbox', hint: 'mentions', run: () => (palette.close(), void showInbox()) },
    { label: 'Portfolio', hint: 'all projects', run: () => (palette.close(), (location.hash = '#!portfolio')) },
    { label: 'My agents', hint: 'settings', run: () => (palette.close(), void showMyAgents()) },
    { label: 'Notifications', hint: 'settings', run: () => (palette.close(), showNotifications()) },
    ...(state.room?.project || tickets.openRef()
      ? [{ label: 'New ticket', hint: state.room?.project ?? tickets.openRef()?.project, run: () => (palette.close(), void tickets.openNewTicket({ project: tickets.openRef()?.project ?? state.room.project })) }]
      : []),
  ],
  openRoom: (ref) => (location.hash = `#${ref}`),
  openTickets: (project) => (location.hash = `#~${project}/board`),
  openTicket: (ref) => void tickets.openTicket(ref),
  mention: (name) => {
    const box = state.panel === 'thread' ? $('thread-text') : $('composer-text');
    box.value = `${box.value}${box.value && !box.value.endsWith(' ') ? ' ' : ''}@${name} `;
    box.focus();
  },
  search: (query) => void runSearch(query),
  afterTicket: (ref) => {
    if (tickets.openRef()?.ref === ref) void tickets.openTicket(ref, { refresh: true, force: true });
  },
  notify: toast,
});

// Say where the palette is: in the sidebar's search box.
$('search-input').placeholder = `Search · ${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl+K'}`;

document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
    if ($('app').hidden) return;
    event.preventDefault();
    palette.open();
    return;
  }
  // Escape closes the open panel, unless it is closing something smaller (a menu, a dialog, a draft).
  if (event.key !== 'Escape' || event.defaultPrevented || palette.isOpen()) return;
  if (document.querySelector('dialog[open]')) return;
  const target = event.target;
  if (target?.matches?.('input, textarea, select') && target.value) return;
  if (state.panel) {
    event.preventDefault();
    closePanel();
  }
});

/** Opens a sign-in link (#signin=…) if there is one, then starts the app. */
async function boot() {
  const link = /^#signin=([\w-]+)$/.exec(location.hash);
  if (!link) return start();
  history.replaceState(null, '', location.pathname + location.search);
  let signedIn = null;
  let problem = null;
  try {
    // Already signed in? Say whose link this is and ask, so nobody is quietly switched into someone
    // else's account (where what they type would land).
    const current = await api('/me').catch(() => null);
    const setupInfo = await api('/setup').catch(() => ({}));
    const proxy = setupInfo.proxy;
    // Behind a sign-in proxy with a login linked to nobody, using the link also links that login:
    // say so plainly first, since from then on that login signs in as this account.
    const oidcPending = setupInfo.oidc?.pending;
    const linking = Boolean((proxy?.identity && !proxy.user) || oidcPending);
    const vouched = proxy?.identity && !proxy.user ? { label: proxy.label, identity: proxy.identity } : oidcPending ? { label: setupInfo.oidc.label, identity: oidcPending } : null;
    const target = current || linking ? await api('/signin/peek', { method: 'POST', body: { code: link[1] } }) : null;
    if (current && target.name === current.name) problem = null;
    else if (current && !confirm(`This link signs you in as ${target.name}. You are signed in as ${current.name}.\n\nOnly continue if you asked for this link. Switch to ${target.name}?`)) problem = null;
    else if (linking && !confirm(`This link signs you in as ${target.name}, and links your ${vouched.label} login ${vouched.identity} to ${target.name}: from then on, ${vouched.label} signs you in as ${target.name}.\n\nOnly continue if ${target.name} is you.`)) problem = null;
    else signedIn = await api('/signin', { method: 'POST', body: { code: link[1], link: linking } });
  } catch (err) {
    problem = err.message;
  }
  await start();
  if (signedIn?.firstTime) guide.showWelcome(signedIn.name);
  if (problem && !$('login').hidden) {
    $('login-error').textContent = `${problem}.`;
    $('login-error').hidden = false;
  } else if (problem) {
    alert(`That sign-in link did not work: ${problem}. You are still signed in as ${state.me.name}.`);
  }
}

boot().catch((err) => {
  document.body.textContent = `Orco failed to load: ${err.message}`;
});
