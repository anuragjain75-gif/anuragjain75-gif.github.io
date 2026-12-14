'use strict';

const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lilamaya-retirement-test-'));
process.env.XDG_STATE_HOME = scratch;
test.after(() => fs.rmSync(scratch, {recursive: true, force: true}));

const project = path.resolve(__dirname, '../..');
const publishing = path.join(project, 'scripts/publishing');
const {createPublisher} = require(publishing + '/service.cjs');
const {lease} = require(publishing + '/workspace.cjs');
const {locked} = require(publishing + '/process-lock.cjs');
const {assertCaptureAvailable, dryRun, retire, sweep} = require(publishing + '/capture-retirement.cjs');
const {Engine} = require(publishing + '/engine/transaction-engine.cjs');
const {mockRemote, readRemote} = require(publishing + '/engine/mock-git.cjs');
const {MockRemote} = require(publishing + '/engine/mock-remote.cjs');
const {GitHubProvider} = require(publishing + '/github-provider.cjs');
const {hash} = require(publishing + '/engine/editor-publish.cjs');

const entry = 'content/ideas/retirement-fixture/index.md';
const source = '---\ntitle: Retirement fixture\ndate: "2020-01-01"\ndraft: true\n---\n\nSynthetic publication.\n';
const revision = 'LOCAL:' + hash(source);
const cardInput = Buffer.from('{"fixture":"exact renderer input"}\n');
const exists = p => fs.existsSync(p);
const git = (repo, args, input) => execFileSync('/usr/bin/git', ['-C', repo, ...args], {input, stdio: ['pipe', 'pipe', 'pipe']}).toString().trim();
const temp = label => fs.mkdtempSync(path.join(scratch, label + '-'));

function importObjects(repo, objects) {
  for (const [id, object] of Object.entries(objects)) {
    assert.equal(git(repo, ['hash-object', '-w', '-t', object.type, '--stdin'], Buffer.from(object.data, 'base64')), id);
  }
}

function createSite() {
  const approved = require(publishing + '/foundation-lock.json').files;
  const data = Object.fromEntries(Object.keys(approved).map(p => [p, fs.readFileSync(path.join(project, p))]));
  for (const group of ['assets', 'layouts']) {
    for (const f of fs.readdirSync(path.join(project, group), {recursive: true, withFileTypes: true})) {
      if (!f.isFile() || f.name === 'jsconfig.json' || f.name.includes('.backup-')) continue;
      const p = path.join(f.parentPath, f.name);
      data[path.relative(project, p)] = fs.readFileSync(p);
    }
  }
  data['static/images/retirement-padding.bin'] = Buffer.alloc(1024 * 1024, 45);
  return data;
}

let template, evidenceRepo;
test.before(async () => {
  evidenceRepo = temp('repo');
  git(evidenceRepo, ['init', '-q']);
  const stateRoot = temp('seed');
  const remote = new MockRemote(mockRemote(createSite()));
  importObjects(evidenceRepo, remote.observe().remote.objects);
  const transport = () => { throw Error('Network must stay disabled'); };
  transport.offlineMock = true;
  const provider = new GitHubProvider({owner: 'fixture', repo: 'retirement', transport});
  Object.assign(provider, {
    snapshot: async () => remote.observe().remote,
    actor: async () => ({name: 'Fixture', email: 'fixture@example.invalid'}),
    head: async () => remote.observe().remote.ref.oid,
    contains: async (head, id) => head === id ? {tree: {sha: readRemote(remote.observe().remote).tree}} : null,
    publish: async tx => { remote.compareAndSwap(tx); importObjects(evidenceRepo, tx.objects); },
    deployment: async () => ({state: 'live', message: 'Fixture deployment'}),
  });
  const pub = createPublisher({
    root: evidenceRepo, provider, stateRoot,
    storage: {readLocalFile: () => ({sha: revision, content: source})},
    catalog: () => [{path: entry}],
  });
  const ticket = pub.createTicket({path: entry, sha: revision});
  await pub.prepare(ticket);
  const engine = new Engine(path.join(stateRoot, 'journals'));
  const op = engine.load(ticket.operation);
  const originalCapture = temp('capture');
  fs.cpSync(op.descriptor.localRoot, originalCapture, {recursive: true});
  const originalSnapshot = temp('snapshot');
  fs.cpSync(op.descriptor.snapshot, originalSnapshot, {recursive: true});
  fs.writeFileSync(path.join(originalCapture, 'card-input.json'), cardInput);
  template = {op, originalCapture, originalSnapshot, engine, pub, ticket};
});

function fixture({legacy = false, removal = false} = {}) {
  const state = temp('state');
  for (const p of ['builds', 'captures', 'journals', 'snapshots']) fs.mkdirSync(path.join(state, p), {mode: 0o700});
  const engine = new Engine(path.join(state, 'journals'));
  const id = template.op.tx.operationId;
  const capture = path.join(state, 'captures', legacy ? 'capture-legacy' : path.basename(template.op.descriptor.localRoot));
  fs.cpSync(template.originalCapture, capture, {recursive: true});
  fs.chmodSync(capture, 0o700);
  if (legacy) fs.unlinkSync(path.join(capture, '.journal-handoff'));
  const snapshot = path.join(state, 'snapshots', template.op.descriptor.plan.id);
  fs.cpSync(template.originalSnapshot, snapshot, {recursive: true});
  const descriptor = structuredClone(template.op.descriptor);
  descriptor.localRoot = descriptor.plan.request.localRoot = capture;
  descriptor.snapshot = snapshot;
  if (removal) descriptor.plan.request.documentRequest.removal = 'unpublish';
  engine.journal.create(template.op.tx, descriptor);
  const record = kind => path.join(state, 'capture-retirement', kind, id + '.json');
  const append = (type, data = {}) => engine.journal.append(id, type, data);
  const accept = (state = 'live') => {
    append('ATTEMPT_STARTED');
    append('ACCEPTED', {status: 'GITHUB_ACCEPTED'});
    if (state) append('DEPLOYMENT', {state, deployment: state,
      status: {live: 'LIVE_VERIFIED', failed: 'DEPLOYMENT_FAILED', deploying: 'DEPLOYMENT_PENDING'}[state]});
  };
  const underLock = action => locked(engine.journal.root, 'capture-retirement', action);
  const apply = (approval, repo = evidenceRepo) => underLock(() => retire(repo, engine.journal, id, approval));
  const scan = () => underLock(() => sweep(evidenceRepo, engine.journal));
  return {engine, id, capture, snapshot, record, append, accept, apply, scan};
}

test('automatic lifecycle retires a live capture after proof and preserves sealed evidence', async () => {
  const {pub, ticket, engine} = template;
  const before = engine.load(ticket.operation);
  const prepared = fs.readFileSync(path.join(engine.journal.directory(ticket.operation), 'prepared.json'));
  await pub.confirm(ticket, ticket.confirm);
  assert.ok(exists(before.descriptor.localRoot));
  await pub.status(ticket);
  assert.equal(exists(before.descriptor.localRoot), false);
  assert.equal(engine.load(ticket.operation).current.status, 'LIVE_VERIFIED');
  assert.deepEqual(engine.load(ticket.operation).tx.expectedLive, before.tx.expectedLive);
  assert.deepEqual(fs.readFileSync(path.join(engine.journal.directory(ticket.operation), 'prepared.json')), prepared);
  assert.ok(exists(before.descriptor.snapshot));
  assert.throws(() => assertCaptureAvailable(engine.journal.root, ticket.operation), /entered retirement/);
});

for (const state of ['failed', 'rejected']) test('retires ' + state + ' with verified durable evidence', async () => {
  const f = fixture();
  if (state === 'failed') f.accept('failed');
  else f.append('REJECTED');
  const original = f.engine.journal.read(f.id);
  await f.scan();
  assert.equal(exists(f.capture), false);
  const receipt = JSON.parse(fs.readFileSync(f.record('completed')));
  assert.deepEqual(f.engine.journal.read(f.id), original);
  assert.equal(receipt.operation, f.id);
  assert.deepEqual(Buffer.from(receipt.files.find(x => x.path === 'card-input.json').bytes, 'base64'), cardInput);
  assert.equal(receipt.pins.length, state === 'failed' ? 2 : 1);
  for (const id of receipt.pins) assert.equal(git(evidenceRepo, ['rev-parse', 'refs/lilamaya/capture-evidence/' + id]), id);
});

for (const [label, setup] of [
  ['prepared / cancelled without durable evidence', () => {}],
  ['interrupted before acknowledgement', f => f.append('ATTEMPT_STARTED')],
  ['uncertain submission pending reconciliation', f => { f.append('ATTEMPT_STARTED'); f.append('UNKNOWN'); }],
  ['accepted pending deployment verification', f => f.accept('deploying')],
  ['accepted removal with unresolved finalization', f => f.accept()],
]) test('retains ' + label, async () => {
  const f = fixture({removal: label.includes('removal')});
  setup(f);
  await f.scan();
  assert.ok(exists(f.capture));
  assert.equal(exists(f.record('pending')), false);
  assert.equal(dryRun(evidenceRepo, f.engine.journal)[0].eligible, false);
});

test('legacy capture requires a matching explicit approval and keeps its local-only bytes', async () => {
  const f = fixture({legacy: true});
  f.accept();
  await f.scan();
  assert.ok(exists(f.capture));
  const [plan] = dryRun(evidenceRepo, f.engine.journal);
  assert.equal(plan.eligible, true);
  assert.ok(plan.gitFiles > 5);
  await assert.rejects(f.apply('0'.repeat(64)), /repeat the dry run/);
  assert.ok(exists(f.capture));
  await f.apply(plan.approval);
  assert.equal(exists(f.capture), false);
  assert.equal((await f.apply(plan.approval)).retired, true);
  const receipt = JSON.parse(fs.readFileSync(f.record('completed')));
  assert.equal(receipt.files.find(x => x.path === 'card-input.json').sha256, hash(cardInput));
});

test('missing Git objects, damaged snapshot and changed capture all fail closed', async () => {
  const f = fixture();
  f.accept();
  const empty = temp('empty-repo');
  git(empty, ['init', '-q']);
  await assert.rejects(f.apply(undefined, empty), /required local Git commit/i);
  const payload = f.engine.load(f.id).descriptor.plan.payload[0];
  const file = path.join(f.snapshot, payload.path);
  const saved = fs.readFileSync(file);
  fs.appendFileSync(file, 'corrupt');
  await assert.rejects(f.apply(), /Snapshot bytes/);
  fs.writeFileSync(file, saved);
  fs.appendFileSync(path.join(f.capture, entry), 'changed');
  await assert.rejects(f.apply(), /reviewed inputs/);
  assert.ok(exists(f.capture));
});

test('directory leases, publisher lock and symlink boundaries prevent unsafe retirement', async () => {
  const f = fixture();
  f.accept();
  const fd = fs.openSync(f.capture, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    assert.ok(lease(fd));
    await assert.rejects(f.apply(), /live directory lease/);
  } finally { fs.closeSync(fd); }
  await locked(f.engine.journal.root, 'hold-lock', async () => {
    await assert.rejects(f.apply(), /publication lock/);
  });
  fs.symlinkSync(f.snapshot, path.join(f.capture, 'unsafe-link'));
  await assert.rejects(f.apply(), /Unsupported capture entry/);
  assert.ok(exists(f.snapshot));
  fs.unlinkSync(path.join(f.capture, 'unsafe-link'));
  fs.renameSync(f.capture, f.capture + '-original');
  fs.symlinkSync(f.capture + '-original', f.capture);
  await assert.rejects(f.apply(), /ENOTDIR|ELOOP/);
  assert.ok(exists(f.capture + '-original'));
});

test('interruption before durable intent leaves the full capture and can retry', async t => {
  const f = fixture();
  f.accept();
  const link = fs.linkSync;
  const fail = t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === f.record('pending')) throw Error('Fixture interruption before retirement intent');
    return link(from, to);
  });
  await assert.rejects(f.apply(), /before retirement intent/);
  assert.ok(exists(path.join(f.capture, entry)));
  assert.equal(exists(f.record('pending')), false);
  fail.mock.restore();
  await f.scan();
  assert.ok(exists(f.record('completed')));
});

test('cleanup error during capture deletion leaves durable intent and resumes safely', async t => {
  const f = fixture();
  f.accept();
  const unlink = fs.unlinkSync;
  const fail = t.mock.method(fs, 'unlinkSync', p => {
    if (/^\/proc\/self\/fd\/\d+\/index\.md$/.test(p)) throw Error('Fixture interruption during removal');
    return unlink(p);
  });
  await assert.rejects(f.apply(), /during removal/);
  assert.ok(exists(f.record('pending')));
  assert.ok(exists(f.capture));
  assert.throws(() => assertCaptureAvailable(f.engine.journal.root, f.id), /entered retirement/);
  fail.mock.restore();
  const staleLock = path.join(f.engine.journal.root, '.publisher-lock');
  fs.mkdirSync(staleLock);
  fs.writeFileSync(path.join(staleLock, 'owner.json'), JSON.stringify({
    pid: 1, boot: 'earlier boot', start: '1', operation: 'capture-retirement'
  }));
  await f.scan();
  assert.ok(exists(f.record('completed')));
  assert.equal(exists(f.capture), false);
  assert.equal(exists(f.record('pending')), false);
});

test('failure after deletion resumes completion without another submission', async t => {
  const f = fixture();
  f.accept();
  const before = f.engine.journal.read(f.id);
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.record('completed')) throw Error('Fixture interruption after removal');
    return rename(from, to);
  });
  await assert.rejects(f.apply(), /after removal/);
  assert.equal(exists(f.capture), false);
  assert.ok(exists(f.record('pending')));
  fail.mock.restore();
  await f.scan();
  await f.scan();
  assert.ok(exists(f.record('completed')));
  assert.deepEqual(f.engine.journal.read(f.id), before);
  assert.equal(f.engine.load(f.id).current.submission, 'accepted');
});
