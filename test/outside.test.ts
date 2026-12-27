import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { type OrcoError, Store } from '../src/store.js';

describe('waiting on someone outside Orco (#162)', () => {
  const setup = () => {
    const store = new Store(openDatabase(':memory:'));
    const ana = store.createUser('ana').participant;
    const ben = store.createUser('ben').participant;
    const cara = store.createUser('cara').participant; // not in the project
    const bot = store.createAgent('ana', 'ana-bot').participant;
    store.createProject(ana, 'ops');
    store.addMember(ana, 'ops', 'ben');
    return { store, ana, ben, cara, bot };
  };

  it('takes a free-text party, pings nobody, and switches back to a person cleanly', () => {
    const { store, ana, ben, bot } = setup();
    store.tickets.create(ana, 'ops', { title: 'Dock: new door seal' });
    store.tickets.update(bot, 'OPS-1', { waitingOn: 'vendor', waitingAsk: 'Quote for the seal' });
    let t = store.tickets.get(ana, 'OPS-1');
    assert.equal(t.waitingOn, null);
    assert.deepEqual({ party: t.waitingOutside?.party, ask: t.waitingOutside?.ask }, { party: 'vendor', ask: 'Quote for the seal' });
    for (const p of [ana, ben]) assert.equal(store.tickets.waitingFor(p).length, 0, `nothing in ${p.name}'s Needs you`);
    assert.ok(t.activity.some((a) => JSON.stringify(a.detail).includes('vendor (outside Orco)')));
    store.tickets.update(bot, 'OPS-1', { waitingOn: 'ben', waitingAsk: 'Check the seal fits' });
    t = store.tickets.get(ana, 'OPS-1');
    assert.equal(t.waitingOutside, null);
    assert.equal(t.waitingOn?.person, 'ben');
    assert.equal(store.tickets.waitingFor(ben).length, 1);
    store.tickets.update(bot, 'OPS-1', { waitingOn: null });
    t = store.tickets.get(ana, 'OPS-1');
    assert.equal(t.waitingOn, null);
    assert.equal(t.waitingOutside, null);
  });

  it('still refuses a real person who cannot see the project, and an outside party needs no ask', () => {
    const { store, ana } = setup();
    store.tickets.create(ana, 'ops', { title: 'Dock: lights', waitingOn: 'IT' });
    assert.equal(store.tickets.get(ana, 'OPS-1').waitingOutside?.party, 'IT');
    assert.throws(() => store.tickets.update(ana, 'OPS-1', { waitingOn: 'cara', waitingAsk: 'look' }), (e: OrcoError) => e.code === 'invalid');
  });
});
