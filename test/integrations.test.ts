import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/http.js';
import { actingForAllows } from '../src/integrations.js';
import { type OrcoError, Store } from '../src/store.js';

/* Integration tokens: look people up by email (#159) and act for a member (#152). */
let base: string;
let stop: () => Promise<void>;
let store: Store;
let full: string;
let readOnly: string;

before(async () => {
  store = new Store(openDatabase(':memory:'));
  const ana = store.createUser('ana').participant; // org admin
  store.createUser('ben');
  store.createUser('cara'); // not in the project
  store.createProject(ana, 'ops');
  store.addMember(ana, 'ops', 'ben');
  store.identities.link(null, 'ben', 'Ben.Smith@Example.com');
  store.identities.link(null, 'cara', 'cara@example.com');
  store.tickets.create(ana, 'ops', { title: 'Warehouse: measure the racks' });
  full = store.integrations.create(null, 'chat-assistant', ['people:read', 'act_as']).token;
  readOnly = store.integrations.create(null, 'directory', 'people:read').token;
  const { app, close } = createApp(store);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  stop = async () => {
    await close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
});
after(() => stop());

const call = (method: string, path: string, token: string, actAs?: string, body?: unknown) =>
  fetch(`${base}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(actAs ? { 'x-orco-act-as': actAs } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

describe('integration tokens (#159, #152)', () => {
  it('looks a member up by the email they sign in with, case-blind; an unknown email is not found', async () => {
    const res = await call('GET', '/integration/people?email=ben.smith@EXAMPLE.com', readOnly);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { id: store.participantByName('ben')!.id, name: 'ben' });
    assert.equal((await call('GET', '/integration/people?email=nobody@example.com', readOnly)).status, 404);
    assert.equal((await call('GET', '/integration/people?email=ben.smith@example.com', 'orco_i_wrong')).status, 403);
  });

  it('acting for a member, a comment and a status change show the member as author and the integration as the channel', async () => {
    assert.equal((await call('POST', '/tickets/OPS-1/comments', full, 'ben.smith@example.com', { text: 'About halfway through measuring' })).status, 201);
    assert.equal((await call('POST', '/tickets/OPS-1', full, 'ben', { status: 'In Progress' })).status, 200);
    const ticket = store.tickets.get(store.participantByName('ana')!, 'OPS-1');
    const comment = ticket.activity.find((a) => a.kind === 'comment')!;
    const change = ticket.activity.find((a) => a.kind === 'change')!;
    for (const entry of [comment, change]) {
      assert.equal(entry.actor, 'ben');
      assert.equal(entry.via, 'chat-assistant');
    }
  });

  it('cannot act for someone who could not do it themselves, nor reach approvals, the audit log or admin routes', async () => {
    assert.equal((await call('POST', '/tickets/OPS-1/comments', full, 'cara@example.com', { text: 'sneaky' })).status, 404, 'cara cannot see the project');
    assert.equal((await call('POST', '/tickets/OPS-1/comments', readOnly, 'ben', { text: 'no act_as scope' })).status, 401);
    assert.equal((await call('POST', '/tickets/OPS-1/comments', full, undefined, { text: 'nobody named' })).status, 401);
    assert.equal((await call('GET', '/audit', full, 'ana')).status, 403);
    assert.equal((await call('POST', '/me/token', full, 'ana', {})).status, 403);
    assert.equal((await call('POST', '/integrations', full, 'ana', { name: 'x', scopes: ['act_as'] })).status, 403);
    assert.equal(actingForAllows('POST', '/api/approvals/3/decide'), false);
    assert.equal(actingForAllows('POST', '/api/tickets/OPS-1/mode'), false);
    assert.equal(actingForAllows('GET', '/api/tickets/OPS-1'), true);
  });

  it('only org admins make, list and revoke them; a revoked token stops working', async () => {
    const ben = store.participantByName('ben')!;
    assert.throws(() => store.integrations.create(ben, 'x', ['act_as']), (e: OrcoError) => e.code === 'forbidden');
    assert.throws(() => store.integrations.create(null, 'Bad Name', ['act_as']), (e: OrcoError) => e.code === 'invalid');
    assert.throws(() => store.integrations.create(null, 'y', ['everything']), (e: OrcoError) => e.code === 'invalid');
    assert.deepEqual(store.integrations.list(null).map((i) => i.name), ['chat-assistant', 'directory']);
    store.integrations.revoke(null, 'directory');
    assert.equal((await call('GET', '/integration/people?email=ben.smith@example.com', readOnly)).status, 403);
  });
});
