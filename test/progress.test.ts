import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { type OrcoError, Store } from '../src/store.js';
import { checkProgress } from '../src/tickets.js';

describe('manual progress on a ticket (#153)', () => {
  const setup = () => {
    const store = new Store(openDatabase(':memory:'));
    const ana = store.createUser('ana').participant;
    const bot = store.createAgent('ana', 'ana-bot').participant;
    store.createProject(ana, 'ops');
    return { store, ana, bot };
  };

  it('shows 50% on a ticket without a checklist, with a history entry, set by a person or an agent', () => {
    const { store, ana, bot } = setup();
    store.tickets.create(ana, 'ops', { title: 'Warehouse: measure the racks' });
    assert.equal(store.tickets.get(ana, 'OPS-1').progress, null);
    store.tickets.update(bot, 'OPS-1', { progress: 50 });
    const t = store.tickets.get(ana, 'OPS-1');
    assert.deepEqual(t.progress, { percent: 50, from: 'manual' });
    assert.equal(store.tickets.list(ana, { project: 'ops' })[0]!.progress?.percent, 50);
    const entry = t.activity.find((a) => a.kind === 'change' && JSON.stringify(a.detail).includes('progress'));
    assert.ok(entry, 'history entry');
    assert.equal(entry!.actor, 'ana-bot');
    store.tickets.update(ana, 'OPS-1', { progress: null });
    assert.equal(store.tickets.get(ana, 'OPS-1').progress, null);
  });

  it('lets a checklist decide when there is one, keeping the hand-set value', () => {
    const { store, ana } = setup();
    store.tickets.create(ana, 'ops', { title: 'Warehouse: new shelves', progress: 80, criteriaAdd: ['Order', 'Install', 'Label', 'Photo'] });
    const [first] = store.tickets.get(ana, 'OPS-1').criteriaItems;
    store.tickets.update(ana, 'OPS-1', { criteriaDone: [first!.id] });
    const t = store.tickets.get(ana, 'OPS-1');
    assert.deepEqual(t.progress, { percent: 25, from: 'checklist' });
    assert.equal(t.manualProgress, 80);
  });

  it('reads words and percentages, and refuses anything outside 0-100', () => {
    assert.equal(checkProgress('half'), 50);
    assert.equal(checkProgress('75%'), 75);
    assert.equal(checkProgress(33.4), 33);
    for (const bad of [101, -1, 'lots', Number.NaN]) assert.throws(() => checkProgress(bad), (e: OrcoError) => e.code === 'invalid');
  });
});
