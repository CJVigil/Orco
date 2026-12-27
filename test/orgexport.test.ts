import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openDatabase } from '../src/db.js';
import { exportCsv, exportOrg, importOrg } from '../src/orgexport.js';
import { searchAll } from '../src/search.js';
import { type OrcoError, Store } from '../src/store.js';

describe('full organization export and import (#155)', () => {
  const source = () => {
    const store = new Store(openDatabase(':memory:'));
    const ana = store.createUser('ana').participant;
    store.createUser('ben');
    store.createAgent('ana', 'ana-bot');
    store.identities.link(null, 'ben', 'ben@example.com');
    store.createProject(ana, 'ops', { template: 'team' });
    store.addMember(ana, 'ops', 'ben');
    store.tickets.createLabel(ana, 'ops', 'urgent');
    store.tickets.create(ana, 'ops', { title: 'Dock: new door seal', description: 'Seal is torn', folder: 'Maintenance', criteriaAdd: ['Order', 'Fit'] });
    store.tickets.create(ana, 'ops', { title: 'Racks: measure aisle 3', assignee: 'ben', progress: 50 });
    store.tickets.update(ana, 'OPS-2', { parent: 'OPS-1' });
    store.tickets.comment(store.participantByName('ben')!, 'OPS-1', 'Vendor says Tuesday, "maybe" Wednesday');
    store.tickets.update(store.participantByName('ana-bot')!, 'OPS-1', { status: 'Doing' });
    const file = store.ticketFiles.upload(ana, 'ops', Buffer.from('hello'), 'note.txt');
    store.tickets.comment(ana, 'OPS-2', 'See the note', [file.id]);
    store.tickets.update(ana, 'OPS-2', { labels: ['urgent'] });
    store.notes.save(ana, 'ops', { title: 'Dock rules', body: 'Doors closed after 6pm' });
    return { store, ana };
  };

  it('export then import into an empty server reproduces the projects, tickets and comments', () => {
    const { store, ana } = source();
    const bundle = JSON.parse(JSON.stringify(exportOrg(store, ana)));
    const target = new Store(openDatabase(':memory:'));
    const carol = target.createUser('carol').participant; // whoever runs the new server
    const result = importOrg(target, carol, bundle);
    assert.deepEqual({ projects: result.projects, tickets: result.tickets, comments: result.comments }, { projects: 1, tickets: 2, comments: 2 });
    const a = target.participantByName('ana')!;
    const t1 = target.tickets.get(a, 'OPS-1');
    const before = store.tickets.get(ana, 'OPS-1');
    assert.equal(t1.title, before.title);
    assert.equal(t1.status.name, 'Doing');
    assert.equal(t1.folder?.name, 'Maintenance');
    assert.deepEqual(t1.criteriaItems.map((c) => c.text), ['Order', 'Fit']);
    assert.deepEqual(
      t1.activity.map((x) => [x.kind, x.actor, x.body, x.createdAt]),
      before.activity.map((x) => [x.kind, x.actor, x.body, x.createdAt]),
      'comments and history with their authors and times',
    );
    const t2 = target.tickets.get(a, 'OPS-2');
    assert.equal(t2.parent, 'OPS-1');
    assert.equal(t2.assignee?.name, 'ben');
    assert.equal(t2.progress?.percent, 50);
    assert.deepEqual(t2.labels.map((l) => l.name), ['urgent']);
    const files = target.ticketFiles.list(a, 'OPS-2');
    assert.equal(files.length, 1);
    assert.equal(target.ticketFiles.get(a, files[0]!.id).data.toString(), 'hello');
    // Numbering carries on, emails sign people in, and search works.
    assert.equal(target.tickets.create(a, 'ops', { title: 'Lights: bay 2' }).ticket.ref, 'OPS-3');
    assert.equal(target.identities.userFor('ben@example.com')?.name, 'ben');
    assert.ok(searchAll(target, a, 'door seal').some((h) => h.kind === 'ticket'));
    assert.equal(target.tickets.plan(a, 'ops').codeFeatures, false);
  });

  it('writes CSVs, refuses a server that already has projects, and is for org admins only', () => {
    const { store, ana } = source();
    const bundle = exportOrg(store, ana);
    const files = exportCsv(bundle);
    assert.match(files['tickets.csv'], /^project,ref,title/);
    assert.match(files['comments.csv'], /ops,OPS-1,ben,.*,"Vendor says Tuesday, ""maybe"" Wednesday"/);
    assert.throws(() => exportOrg(store, store.participantByName('ben')!), (e: OrcoError) => e.code === 'forbidden');
    assert.throws(() => importOrg(store, ana, bundle), (e: OrcoError) => e.code === 'conflict');
    assert.throws(() => importOrg(new Store(openDatabase(':memory:')), null, { format: 'nope' }), (e: OrcoError) => e.code === 'invalid');
  });
});
