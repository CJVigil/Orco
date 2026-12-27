import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { searchAll } from '../src/search.js';
import { type OrcoError, Store } from '../src/store.js';

describe('remove confidential text (#160)', () => {
  const setup = () => {
    const store = new Store(openDatabase(':memory:'));
    const ana = store.createUser('ana').participant; // project admin
    const ben = store.createUser('ben').participant;
    const bot = store.createAgent('ana', 'ana-bot').participant;
    store.createProject(ana, 'ops');
    store.addMember(ana, 'ops', 'ben');
    store.tickets.create(ana, 'ops', { title: 'Payroll: export for March' });
    return { store, ana, ben, bot };
  };
  const secret = 'salary of Jordan is 98000';

  it('an agent removes a comment and an old next step it wrote; neither is found on the ticket, in history or in search', () => {
    const { store, ana, bot } = setup();
    const t1 = store.tickets.comment(bot, 'OPS-1', `Note: ${secret}`);
    const comment = t1.activity.find((a) => a.kind === 'comment')!;
    store.tickets.update(bot, 'OPS-1', { nextStep: `Check ${secret}` });
    store.tickets.update(bot, 'OPS-1', { nextStep: 'Send the export to finance' });
    const change = store.tickets.get(ana, 'OPS-1').activity.find((a) => a.kind === 'change' && JSON.stringify(a.detail).includes(secret))!;
    assert.ok(searchAll(store, ana, 'salary Jordan').length > 0, 'found before');
    store.tickets.removeText(bot, 'OPS-1', comment.id);
    store.tickets.removeText(bot, 'OPS-1', change.id, 'nextStep');
    // The second change ("Check …" -> "Send …") also holds it as the old value.
    const later = store.tickets.get(ana, 'OPS-1').activity.filter((a) => a.kind === 'change' && JSON.stringify(a.detail).includes(secret));
    for (const e of later) store.tickets.removeText(bot, 'OPS-1', e.id, 'nextStep');
    const t = store.tickets.get(ana, 'OPS-1');
    assert.ok(!JSON.stringify(t).includes('98000'), 'not on the ticket or in its history (what get_ticket returns)');
    assert.equal(t.activity.find((a) => a.id === comment.id)!.body, '(removed by ana-bot)');
    assert.equal(t.activity.find((a) => a.id === comment.id)!.actor, 'ana-bot', 'entry and author stay');
    assert.equal(t.nextStep?.text, 'Send the export to finance');
    assert.equal(searchAll(store, ana, 'salary Jordan').length, 0, 'gone from search');
  });

  it('only the author, the agent\'s owner or a project admin may remove it', () => {
    const { store, ana, ben, bot } = setup();
    const id = store.tickets.comment(ben, 'OPS-1', 'my own words').activity.at(-1)!.id;
    const botId = store.tickets.comment(bot, 'OPS-1', 'agent words').activity.at(-1)!.id;
    assert.throws(() => store.tickets.removeText(bot, 'OPS-1', id), (e: OrcoError) => e.code === 'forbidden');
    assert.throws(() => store.tickets.removeText(ben, 'OPS-1', botId), (e: OrcoError) => e.code === 'forbidden');
    store.tickets.removeText(ana, 'OPS-1', botId); // owner and admin
    store.tickets.removeText(ana, 'OPS-1', id); // admin
    assert.throws(() => store.tickets.removeText(ana, 'OPS-1', 99999), (e: OrcoError) => e.code === 'not_found');
  });
});
