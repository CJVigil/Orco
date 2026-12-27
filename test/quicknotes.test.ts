import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { dayReport, reportMarkdown } from '../src/report.js';
import { searchAll } from '../src/search.js';
import { type OrcoError, Store } from '../src/store.js';

describe('quick notes (#161)', () => {
  const setup = () => {
    const store = new Store(openDatabase(':memory:'), { now: () => Date.parse('2026-12-27T10:00:00Z') });
    const ana = store.createUser('ana').participant;
    const bot = store.createAgent('ana', 'ana-bot').participant;
    const outsider = store.createUser('zed').participant;
    store.createProject(ana, 'ops');
    store.tickets.create(ana, 'ops', { title: 'Dock: new door seal' });
    return { store, ana, bot, outsider };
  };

  it('logs a question and its answer in one call without touching open tickets, and the day report lists it', () => {
    const { store, ana, bot } = setup();
    const open = () => store.tickets.list(ana, { project: 'ops' }).length;
    const before = open();
    const note = store.quickNotes.add(bot, 'ops', { question: 'Would the pallet fit in bay 3?', answer: 'Yes, 2 cm to spare' });
    assert.equal(note.by, 'ana-bot');
    assert.equal(open(), before, 'the open ticket count does not change');
    const report = dayReport(store, ana, { project: 'ops', from: '2026-12-27T00:00:00Z', to: '2026-12-28T00:00:00Z' });
    assert.deepEqual(report.alsoAnswered.map((n) => n.question), ['Would the pallet fit in bay 3?']);
    assert.match(reportMarkdown(report), /\*\*Also answered\*\* \(1 small question, no ticket\)\n- Would the pallet fit in bay 3\? → Yes, 2 cm to spare \(ana-bot\)/);
    assert.ok(searchAll(store, ana, 'pallet bay').some((h) => h.kind === 'quick' && h.title === 'Would the pallet fit in bay 3?'));
  });

  it('turns into a normal ticket when it grows, keeping its text, once', () => {
    const { store, ana } = setup();
    const note = store.quickNotes.add(ana, 'ops', { question: 'Can the forklift reach the top rack?', answer: 'Only with the extension, which we do not have' });
    const { ticket } = store.quickNotes.toTicket(ana, note.id);
    const t = store.tickets.get(ana, ticket);
    assert.equal(t.title, 'Can the forklift reach the top rack?');
    assert.match(t.description, /Only with the extension/);
    assert.equal(store.quickNotes.get(ana, note.id).ticket, ticket);
    assert.throws(() => store.quickNotes.toTicket(ana, note.id), (e: OrcoError) => e.code === 'conflict');
  });

  it('is private to the project like everything else, and needs both lines', () => {
    const { store, ana, outsider } = setup();
    const note = store.quickNotes.add(ana, 'ops', { question: 'q?', answer: 'a' });
    assert.throws(() => store.quickNotes.get(outsider, note.id), (e: OrcoError) => e.code === 'not_found');
    assert.throws(() => store.quickNotes.add(outsider, 'ops', { question: 'q', answer: 'a' }), (e: OrcoError) => e.code === 'not_found');
    assert.throws(() => store.quickNotes.add(ana, 'ops', { question: 'q', answer: ' ' }), (e: OrcoError) => e.code === 'invalid');
  });
});
