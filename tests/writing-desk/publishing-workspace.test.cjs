'use strict';

const assert = require('node:assert/strict');
const {fork} = require('node:child_process');
const {once} = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Readable} = require('node:stream');
const test = require('node:test');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'publishing-workspace-tests-'));
process.env.XDG_STATE_HOME = scratch;
test.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

const scripts = path.resolve(__dirname, '../../scripts/publishing');
const {createWorkspace} = require(scripts + '/workspace.cjs');
const {locked, recover} = require(scripts + '/process-lock.cjs');
const foundation = require(scripts + '/desk-foundation.cjs');
const {createPublisher} = require(scripts + '/service.cjs');
const {Engine} = require(scripts + '/engine/transaction-engine.cjs');
const {Journal} = require(scripts + '/engine/operation-journal.cjs');
const {mockRemote, readRemote} = require(scripts + '/engine/mock-git.cjs');
const {MockRemote} = require(scripts + '/engine/mock-remote.cjs');
const {hash} = require(scripts + '/engine/editor-publish.cjs');
const {GitHubProvider} = require(scripts + '/github-provider.cjs');

const project = path.resolve(__dirname, '../..');
const entry = 'content/ideas/storage-fixture/index.md';
const source = '---\ntitle: Storage fixture\ndate: "2020-01-01"\ndraft: true\n---\n\nSynthetic publication.\n';
const rev = 'LOCAL:' + hash(source);
const names = dir => fs.readdirSync(dir).sort();
function state() {
  const root = fs.mkdtempSync(path.join(scratch, 'state-'));
  const dirs = Object.fromEntries(['builds', 'captures', 'journals', 'snapshots'].map(name => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, {mode: 0o700});
    return [name, dir];
  }));
  return {root, ...dirs};
}

const approved = require(scripts + '/foundation-lock.json').files;
const site = Object.fromEntries(Object.keys(approved).map(name => [name, fs.readFileSync(path.join(project, name))]));
for (const group of ['assets', 'layouts']) {
  for (const file of fs.readdirSync(path.join(project, group), {recursive: true, withFileTypes: true})) {
    if (!file.isFile() || file.name === 'jsconfig.json' || file.name.includes('.backup-')) continue;
    const p = path.join(file.parentPath, file.name);
    site[path.relative(project, p)] = fs.readFileSync(p);
  }
}

function publisher() {
  const dirs = state();
  const remote = new MockRemote(mockRemote(site));
  const transport = () => { throw Error('Unexpected network use'); };
  transport.offlineMock = true;
  const target = {owner: 'fixture', repo: 'storage', branch: 'main'};
  const provider = new GitHubProvider({...target, transport});
  Object.assign(provider, {
    snapshot: async () => remote.observe().remote,
    actor: async () => ({name: 'Fixture', email: 'fixture@example.invalid'}),
    head: async () => remote.observe().remote.ref.oid,
    contains: async (head, commit) => head === commit ? {tree: {sha: readRemote(remote.observe().remote).tree}} : null,
  });
  let writes = 0;
  provider.publish = async tx => { writes++; remote.compareAndSwap(tx); };
  const pub = createPublisher({
    root: project, provider, stateRoot: dirs.root,
    storage: {readLocalFile: () => ({content: source, sha: rev})},
    catalog: () => [{path: entry}],
    deletion: {
      prepare: (p, sha) => ({path: p, revision: sha, token: 'fixture-review'}),
      identity: () => JSON.stringify({files: [{path: 'index.md', sha256: hash(source)}]}),
    },
  });
  return {...dirs, pub, provider, writes: () => writes, engine: new Engine(dirs.journals)};
}

async function request(pub, url, {cookie, data} = {}) {
  const req = Readable.from(data ? [JSON.stringify(data)] : []);
  Object.assign(req, {url, method: data ? 'POST' : 'GET', headers: {
    host: 'localhost:1314', origin: 'http://localhost:1314', cookie, 'content-type': 'application/json'
  }});
  const res = {
    headers: {}, setHeader(key, value) { this.headers[key] = value; },
    writeHead(status) { this.status = status; }, end(body) { this.body = body; }
  };
  await pub.handle(req, res);
  return res;
}

test('real publish preparation, revalidation, and no-change retries leave only journal inputs', async () => {
  const f = publisher();
  const ticket = f.pub.createTicket({path: entry, sha: rev});
  await f.pub.prepare(ticket);
  assert.deepEqual(names(f.builds), []);
  const op = f.engine.load(ticket.operation);
  assert.equal(op.current.submission, 'not-submitted');
  assert.deepEqual(names(f.captures), [path.basename(op.descriptor.localRoot)]);
  const proof = ticket.plan.manifest.proof;
  assert.equal(proof.htmlHash, hash(Buffer.from(proof.html, 'base64')));
  assert.deepEqual(op.tx.expectedLive, proof);
  assert.equal((await f.pub.confirm(ticket, ticket.confirm)).engineState.submission, 'accepted');
  assert.deepEqual(names(f.builds), []);
  for (let i = 0; i < 3; i++) {
    const retry = f.pub.createTicket({path: entry, sha: rev, direct: true});
    await f.pub.prepare(retry);
    assert.equal(retry.status, 'no-changes');
    assert.deepEqual(names(f.builds), []);
    assert.deepEqual(names(f.captures), [path.basename(op.descriptor.localRoot)]);
  }
  assert.equal(f.writes(), 1);
});

test('cancelled review keeps its prepared capture and cannot submit', async () => {
  const f = publisher();
  const id = 'f'.repeat(48);
  const review = await request(f.pub, '/publishing/review?path=' + encodeURIComponent(entry) + '&sha=' + rev + '&ticket=' + id);
  const cookie = review.headers['Set-Cookie'].split(';')[0];
  const {csrf} = JSON.parse((await request(f.pub, '/publishing/session', {cookie})).body);
  const prepared = JSON.parse((await request(f.pub, '/publishing/prepare', {cookie, data: {csrf}})).body);
  assert.ok(prepared.operation);
  const result = await request(f.pub, '/publishing/cancel', {cookie, data: {csrf}});
  assert.equal(JSON.parse(result.body).status, 'cancelled');
  const confirm = await request(f.pub, '/publishing/confirm', {cookie, data: {csrf, confirmation: prepared.confirmation}});
  assert.equal(confirm.status, 409);
  await locked(f.journals, 'inspect', () => {});
  const op = f.engine.load(prepared.operation);
  assert.equal(op.current.submission, 'not-submitted');
  assert.ok(fs.existsSync(op.descriptor.localRoot));
  assert.deepEqual(names(f.builds), []);
  assert.equal(f.writes(), 0);
});

test('capture is removed when validation fails before journal creation', async () => {
  const f = publisher();
  f.provider.actor = async () => {
    assert.equal(names(f.captures).length, 1);
    throw Error('Fixture actor unavailable');
  };
  await assert.rejects(f.pub.prepare(f.pub.createTicket({path: entry, sha: rev})), /Fixture actor unavailable/);
  assert.deepEqual(names(f.captures), []);
  assert.deepEqual(names(f.journals), []);
});

test('failed removal preparation drops its temporary capture and keeps publication history', async () => {
  const f = publisher();
  const ticket = f.pub.createTicket({path: entry, sha: rev});
  await f.pub.prepare(ticket);
  await f.pub.confirm(ticket, ticket.confirm);
  const captures = names(f.captures);
  const journals = names(f.journals);
  const removal = f.pub.removal();
  const review = await removal.prepare({path: entry, sha: rev});
  f.provider.actor = async () => {
    assert.equal(names(f.captures).length, captures.length + 1);
    throw Error('Fixture removal actor unavailable');
  };
  await assert.rejects(removal.prepare({path: entry, sha: rev, parent: review.parent, action: 'delete-published'}),
    /Fixture removal actor unavailable/);
  assert.deepEqual(names(f.captures), captures);
  assert.deepEqual(names(f.journals), journals);
  assert.equal(f.writes(), 1);
});

test('a journal creation exception keeps the handed-off capture', async t => {
  const f = publisher();
  let journalId;
  t.mock.method(Journal.prototype, 'create', function(tx) {
    journalId = tx.operationId;
    fs.mkdirSync(this.directory(journalId));
    throw Error('Fixture interrupted journal creation');
  });
  await assert.rejects(f.pub.prepare(f.pub.createTicket({path: entry, sha: rev})), /interrupted journal creation/);
  assert.deepEqual(names(f.journals), [journalId]);
  assert.equal(names(f.captures).length, 1);
  assert.doesNotThrow(() => fs.statSync(path.join(f.captures, names(f.captures)[0], entry)));
  await locked(f.journals, 'inspect', () => {});
  assert.equal(names(f.captures).length, 1);
  assert.deepEqual(names(f.builds), []);
  assert.equal(f.writes(), 0);
});

test('failed Hugo and failed proof extraction clean their workspaces', () => {
  const f = state();
  assert.throws(() => foundation.withBuildSite({'hugo.toml': Buffer.from('baseURL = [')}, f.builds, assert.fail),
    /Candidate Hugo build failed/);
  assert.deepEqual(names(f.builds), []);
  assert.throws(() => foundation.build(site, entry, '/ideas/absent/', f.builds), /did not render the selected page/);
  assert.deepEqual(names(f.builds), []);
  assert.throws(() => foundation.withBuildSite({'hugo.toml': site['hugo.toml'], 'static/../escape': Buffer.from('x')},
    f.builds, assert.fail), /Unsafe candidate dependency path/);
  assert.deepEqual(names(f.builds), []);
  assert.equal(fs.existsSync(path.join(f.root, 'escape')), false);
});

test('cleanup skips symlink targets and rejects symlink workspace parents or replacements', t => {
  const f = state();
  const outside = fs.mkdtempSync(path.join(scratch, 'outside-'));
  const evidence = path.join(outside, 'evidence');
  fs.writeFileSync(evidence, 'preserve');
  const alias = path.join(f.root, 'alias');
  fs.symlinkSync(outside, alias);
  assert.throws(() => createWorkspace(alias, 'hugo'), /Unsafe workspace parent/);
  const work = createWorkspace(f.builds, 'hugo');
  fs.symlinkSync(outside, path.join(work.root, 'nested'));
  work.close();
  assert.deepEqual(names(f.builds), []);
  assert.equal(fs.readFileSync(evidence, 'utf8'), 'preserve');
  t.mock.method(process, 'emitWarning', () => {});
  const moved = createWorkspace(f.builds, 'hugo');
  fs.renameSync(moved.root, moved.root + '-moved');
  fs.symlinkSync(outside, moved.root);
  moved.close();
  assert.equal(fs.readFileSync(evidence, 'utf8'), 'preserve');
});

test('cleanup failure preserves proof errors and does not cause a second provider write', async t => {
  const f = publisher();
  const rmdir = fs.rmdirSync;
  t.mock.method(fs, 'rmdirSync', (p, opts) => {
    if (/\/hugo-work-[^/]+$/.test(p)) throw Object.assign(Error('Fixture cleanup failure'), {code: 'EACCES'});
    return rmdir(p, opts);
  });
  const warnings = t.mock.method(process, 'emitWarning', () => {});
  assert.throws(() => foundation.withBuildSite(site, f.builds, () => { throw Error('original proof error'); }), /original proof error/);
  const ticket = f.pub.createTicket({path: entry, sha: rev});
  await f.pub.prepare(ticket);
  assert.equal((await f.pub.confirm(ticket, ticket.confirm)).engineState.submission, 'accepted');
  await assert.rejects(f.pub.confirm(ticket, ticket.confirm), /stale/);
  assert.equal(f.writes(), 1);
  assert.ok(warnings.mock.callCount() >= 4);
});

test('restart reclaims interrupted preparation under the publisher lock and respects an inherited lease', {timeout: 15000}, async () => {
  const f = state();
  const workerCode = path.join(f.root, 'worker.cjs');
  fs.writeFileSync(workerCode, `
    const fs=require('node:fs'), cp=require('node:child_process');
    const {locked}=require(${JSON.stringify(scripts + '/process-lock.cjs')});
    const {createWorkspace}=require(${JSON.stringify(scripts + '/workspace.cjs')});
    locked(process.argv[2], 'prepare', async () => {
      const a=createWorkspace(process.argv[3], 'hugo');
      const b=createWorkspace(process.argv[4], 'capture');
      const c=createWorkspace(process.argv[3], 'hugo');
      fs.writeFileSync(a.root+'/payload', 'abandoned build');
      fs.writeFileSync(b.root+'/payload', 'unreferenced capture');
      const child=cp.spawn('/usr/bin/sleep',['60'],{stdio:['ignore','ignore','ignore',c.fd]});
      child.once('spawn',()=>process.send({a:a.root,b:b.root,c:c.root,pid:child.pid}));
      await new Promise(resolve=>setTimeout(resolve,60000));
    }).catch(error=>{console.error(error);process.exitCode=1;});
  `);
  const worker = fork(workerCode, [f.journals, f.builds, f.captures], {silent: true});
  const exited = once(worker, 'exit');
  fs.mkdirSync(path.join(f.captures, 'capture-legacy'));
  let leaseHolder;
  try {
    const [value] = await Promise.race([
      once(worker, 'message'),
      exited.then(([code]) => { throw Error('Fixture worker exited before setup: ' + code); })
    ]);
    leaseHolder = value.pid;
    await assert.rejects(locked(f.journals, 'prepare', assert.fail), /publication lock/);
    assert.throws(() => recover(f.journals), /publication lock/);
    assert.ok(fs.existsSync(value.a));
    worker.kill('SIGKILL');
    await exited;
    await locked(f.journals, 'prepare', () => {
      assert.equal(fs.existsSync(value.a), false);
      assert.equal(fs.existsSync(value.b), false);
      assert.equal(fs.existsSync(value.c), true);
      assert.deepEqual(names(f.captures), ['capture-legacy']);
    });
    process.kill(leaseHolder, 'SIGKILL');
    leaseHolder = undefined;
    for (let n = 0; fs.existsSync(value.c) && n < 30; n++) {
      await new Promise(resolve => setTimeout(resolve, 30));
      await locked(f.journals, 'inspect', () => {});
    }
    assert.equal(fs.existsSync(value.c), false);
  } finally {
    worker.kill('SIGKILL');
    if (leaseHolder) {
      try { process.kill(leaseHolder, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await exited;
  }
});

test('an interrupted submission lock still requires explicit recovery and preserves unresolved inputs', async () => {
  const f = publisher();
  const ticket = f.pub.createTicket({path: entry, sha: rev});
  await f.pub.prepare(ticket);
  f.engine.journal.append(ticket.operation, 'ATTEMPT_STARTED', {});
  const op = f.engine.load(ticket.operation);
  const dir = path.join(f.journals, '.publisher-lock');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({
    pid: 1, boot: 'an earlier boot', start: '1', operation: ticket.operation
  }));
  await assert.rejects(locked(f.journals, 'prepare', assert.fail), /interrupted operation/);
  recover(f.journals);
  await locked(f.journals, 'inspect', () => {});
  assert.equal(f.engine.load(ticket.operation).current.submission, 'unknown');
  assert.ok(fs.existsSync(op.descriptor.localRoot));
  assert.ok(fs.existsSync(op.descriptor.snapshot));
  assert.equal(f.writes(), 0);
});
