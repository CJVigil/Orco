import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { type OrcoError, Store } from '../src/store.js';

describe('simple member mode (#154)', () => {
  const setup = () => {
    const store = new Store(openDatabase(':memory:'));
    const ana = store.createUser('ana').participant; // org admin
    const ben = store.createUser('ben').participant;
    const bot = store.createAgent('ana', 'ana-bot').participant;
    return { store, ana, ben, bot };
  };

  it('a person switches their own view unless an admin locked it', () => {
    const { store, ana, ben } = setup();
    assert.deepEqual(store.uiMode(ben), { mode: 'full', locked: false });
    assert.deepEqual(store.setUiMode(ben, 'ben', 'simple'), { mode: 'simple', locked: false });
    store.setUiMode(ben, 'ben', 'full');
    assert.deepEqual(store.setUiMode(ana, 'ben', 'simple', true), { mode: 'simple', locked: true });
    assert.throws(() => store.setUiMode(ben, 'ben', 'full'), (e: OrcoError) => e.code === 'forbidden');
    store.setUiMode(ana, 'ben', 'simple', false);
    assert.deepEqual(store.setUiMode(ben, 'ben', 'full'), { mode: 'full', locked: false });
  });

  it('only org admins set someone else\'s view or lock one; agents have no view', () => {
    const { store, ana, ben, bot } = setup();
    assert.throws(() => store.setUiMode(ben, 'ana', 'simple'), (e: OrcoError) => e.code === 'forbidden');
    assert.throws(() => store.setUiMode(ben, 'ben', 'simple', true), (e: OrcoError) => e.code === 'forbidden');
    assert.throws(() => store.setUiMode(bot, 'ana-bot', 'simple'), (e: OrcoError) => e.code === 'forbidden');
    assert.throws(() => store.setUiMode(ana, 'ana-bot', 'simple'), (e: OrcoError) => e.code === 'not_found');
    assert.throws(() => store.setUiMode(ana, 'ben', 'tiny'), (e: OrcoError) => e.code === 'invalid');
  });

  it('a member in simple view still creates, updates and comments on tasks', () => {
    const { store, ana, ben } = setup();
    store.createProject(ana, 'ops', { template: 'team' });
    store.addMember(ana, 'ops', 'ben');
    store.setUiMode(ana, 'ben', 'simple', true);
    store.tickets.create(ben, 'ops', { title: 'Dock: sweep bay 2', assignee: 'ben' });
    store.tickets.update(ben, 'OPS-1', { status: 'Doing', progress: 50 });
    store.tickets.comment(ben, 'OPS-1', 'Halfway');
    const mine = store.tickets.list(ben, { assignee: 'me', open: true });
    assert.deepEqual(mine.map((t) => [t.ref, t.status.name, t.progress?.percent]), [['OPS-1', 'Doing', 50]]);
  });
});
