import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { createApp } from '../src/http.js';
import { type OrcoError, Store } from '../src/store.js';

/* Inbound tickets from another system, with a review queue (#156). */
let base: string;
let stop: () => Promise<void>;
let store: Store;
let token: string;

before(async () => {
  store = new Store(openDatabase(':memory:'));
  const ana = store.createUser('ana').participant;
  store.createUser('ben');
  store.createAgent('ana', 'ana-bot');
  store.createProject(ana, 'ops');
  store.addMember(ana, 'ops', 'ben');
  token = store.integrations.create(null, 'request-inbox', ['intake']).token;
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

const send = (body: unknown, t = token) =>
  fetch(`${base}/api/integration/intake`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('inbound tickets with a review queue (#156)', () => {
  it('waits for review, dedupes on the external reference, and only reaches the board once accepted', async () => {
    const ana = store.participantByName('ana')!;
    const req = { project: 'ops', external_ref: 'REQ-1042', title: 'Customer: broken pallet on delivery', description: 'Photos attached in the inbox', url: 'https://inbox.example.com/requests/1042' };
    const first = await send(req);
    assert.equal(first.status, 201);
    const again = await send({ ...req, title: 'Customer: two broken pallets on delivery' });
    assert.equal(again.status, 200, 'the same reference updates, not duplicates');
    assert.equal(store.tickets.list(ana, { project: 'ops' }).length, 0, 'nothing on the board yet');
    const pending = store.intake.pending(ana, 'ops');
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.title, 'Customer: two broken pallets on delivery');
    const accepted = store.intake.accept(ana, pending[0]!.id, { assignee: 'ben' });
    const t = store.tickets.get(ana, accepted.ticket!);
    assert.deepEqual(t.source, { name: 'request-inbox', ref: 'REQ-1042', url: 'https://inbox.example.com/requests/1042' });
    assert.match(t.description, /From request-inbox: \[REQ-1042\]\(https:\/\/inbox\.example\.com\/requests\/1042\)/);
    assert.equal(t.assignee?.name, 'ben');
    // Sent once more after it became a ticket: that one ticket follows.
    assert.equal((await send({ ...req, title: 'Customer: three broken pallets' })).status, 200);
    assert.equal(store.tickets.list(ana, { project: 'ops' }).length, 1);
    assert.equal(store.tickets.get(ana, accepted.ticket!).title, 'Customer: three broken pallets');
  });

  it('a person reviews it: dismissing keeps it off the board; agents and outsiders cannot decide', async () => {
    const ana = store.participantByName('ana')!;
    await send({ project: 'ops', external_ref: 'REQ-2', title: 'Spam' });
    const item = store.intake.pending(ana, 'ops').find((i) => i.externalRef === 'REQ-2')!;
    assert.throws(() => store.intake.accept(store.participantByName('ana-bot')!, item.id), (e: OrcoError) => e.code === 'forbidden');
    store.intake.dismiss(ana, item.id);
    assert.equal(store.intake.pending(ana, 'ops').length, 0);
    assert.throws(() => store.intake.accept(ana, item.id), (e: OrcoError) => e.code === 'conflict');
    assert.ok(!store.tickets.list(ana, { project: 'ops' }).some((t) => t.title === 'Spam'));
  });

  it('needs an integration token with the intake scope', async () => {
    const other = store.integrations.create(null, 'directory', ['people:read']).token;
    assert.equal((await send({ project: 'ops', external_ref: 'X', title: 'x' }, other)).status, 403);
    assert.equal((await send({ project: 'ops', external_ref: 'X', title: 'x' }, 'orco_i_nope')).status, 403);
    assert.equal((await send({ project: 'nowhere', external_ref: 'X', title: 'x' })).status, 404);
  });
});
