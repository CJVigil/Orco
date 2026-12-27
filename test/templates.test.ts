import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { type OrcoError, Store } from '../src/store.js';

describe('project templates (#158)', () => {
  const setup = () => {
    const store = new Store(openDatabase(':memory:'));
    const ana = store.createUser('ana').participant; // org admin
    const ben = store.createUser('ben').participant;
    return { store, ana, ben };
  };

  it('a team project has To do, Doing, Waiting, Done, a few folders, and no code features', () => {
    const { store, ana } = setup();
    store.createProject(ana, 'warehouse', { template: 'team' });
    const plan = store.tickets.plan(ana, 'warehouse');
    assert.deepEqual(plan.statuses.filter((s) => s.category !== 'canceled').map((s) => s.name), ['To do', 'Doing', 'Waiting', 'Done']);
    assert.deepEqual(plan.folders.map((f) => f.name), ['Requests', 'Maintenance', 'General']);
    assert.equal(plan.codeFeatures, false);
    assert.equal(plan.template, 'team');
    const t = store.tickets.create(ana, 'warehouse', { title: 'Dock: fix door' }).ticket;
    assert.equal(t.status.name, 'To do');
  });

  it('keeps the software board as the default', () => {
    const { store, ana } = setup();
    store.createProject(ana, 'api');
    const plan = store.tickets.plan(ana, 'api');
    assert.ok(plan.statuses.some((s) => s.name === 'In Review'));
    assert.equal(plan.codeFeatures, true);
    assert.throws(() => store.createProject(ana, 'x', { template: 'nope' }), (e: OrcoError) => e.code === 'not_found');
  });

  it('org admins edit templates and add their own; others cannot', () => {
    const { store, ana, ben } = setup();
    const input = { description: 'Shop floor', statuses: [{ name: 'New', category: 'unstarted' }, { name: 'Fixing', category: 'started' }, { name: 'Fixed', category: 'completed' }], folders: ['Line 1'], code: false };
    assert.throws(() => store.templates.set(ben, 'shop', input), (e: OrcoError) => e.code === 'forbidden');
    assert.throws(() => store.templates.set(ana, 'shop', { ...input, statuses: [{ name: 'New', category: 'unstarted' }] }), (e: OrcoError) => e.code === 'invalid');
    store.templates.set(ana, 'shop', input);
    store.createProject(ana, 'line', { template: 'shop' });
    assert.deepEqual(store.tickets.plan(ana, 'line').statuses.map((s) => s.name), ['New', 'Fixing', 'Fixed']);
    store.templates.set(ana, 'team', { ...input, folders: [] });
    assert.deepEqual(store.templates.get('team').statuses.map((s) => s.name), ['New', 'Fixing', 'Fixed']);
    store.templates.reset(ana, 'team');
    assert.equal(store.templates.get('team').statuses[0]!.name, 'To do');
  });
});
