'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {Journal, writeExclusive} = require('./engine/operation-journal.cjs');
const {hash, internals: {canonical, safePath}} = require('./engine/editor-publish.cjs');
const {oid} = require('./engine/mock-git.cjs');
const {privateRoot} = require('./private-scratch.cjs');
const {withCapture} = require('./workspace.cjs');

const operationId = /^[a-f0-9]{64}$/;
const gitId = /^[a-f0-9]{40}$/;
const marker = '.journal-handoff';
const automaticName = /^(?:capture|removal)-work-[a-f0-9-]{36}-\d+-\d+-[A-Za-z0-9]{6}$/;
const terminalDeployments = {LIVE_VERIFIED: 'live', DEPLOYMENT_FAILED: 'failed'};
const retirementRoot = journal => path.join(path.dirname(journal), 'capture-retirement');
const captureRoot = journal => path.join(path.dirname(journal), 'captures');
const pinName = id => 'refs/lilamaya/capture-evidence/' + id;
const markerText = id => 'retirement-v1 ' + id + '\n';
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
Object.assign(gitEnv, {GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_OPTIONAL_LOCKS: '0'});

function git(repo, args, input) {
  return execFileSync('/usr/bin/git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...args], {
    input, env: gitEnv, timeout: 30000, maxBuffer: 224 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe']
  });
}

function disposition(records, removal) {
  const last = records.at(-1);
  const attempted = records.some(r => r.type === 'ATTEMPT_STARTED');
  if (last.type === 'REJECTED' && !attempted &&
      records.slice(1, -1).every(r => r.type === 'BEFORE_SEND_FAILURE')) {
    return {state: 'definitively rejected before submission', eligible: true, accepted: false};
  }
  const accepted = records.some(r => r.type === 'ACCEPTED');
  if (!accepted) {
    return {state: attempted || records.some(r => r.type === 'UNKNOWN') ?
      'submission uncertain or pending reconciliation' : 'prepared or no durable terminal record', eligible: false};
  }
  if (removal && !records.some(r => r.type === 'REMOVAL_FINALIZED')) {
    return {state: 'removal finalization unresolved', eligible: false};
  }
  if (attempted && last.type === 'DEPLOYMENT' && terminalDeployments[last.data.status] === last.data.state &&
      Object.hasOwn(terminalDeployments, last.data.status)) {
    return {state: last.data.state === 'live' ? 'accepted and live verified' : 'accepted; deployment failed',
      eligible: true, accepted: true};
  }
  return {state: 'accepted; no supported terminal deployment record', eligible: false};
}

function operation(journal, id, through) {
  const {prepared, records} = new (require('./engine/transaction-engine.cjs').Engine)(journal.root).load(id);
  const {tx, descriptor} = prepared;
  const plan = descriptor.plan;
  const request = plan.request.documentRequest;
  const name = path.basename(descriptor.localRoot);
  const captured = path.join(captureRoot(journal.root), name);
  if (!request.desk || !gitId.test(tx.parent) || !gitId.test(tx.commit) ||
      descriptor.localRoot !== captured || captured !== plan.request.localRoot ||
      !/^(?:capture|removal)-[A-Za-z0-9-]+$/.test(name) ||
      request.expectedRemoteParent !== tx.parent || plan.manifest.expectedRemoteParent !== tx.parent ||
      plan.id !== tx.planId || hash(canonical(plan.manifest)) !== plan.id ||
      canonical(plan.review) !== canonical(plan.approvedReview) ||
      descriptor.approvedReviewHash !== hash(canonical(plan.approvedReview))) {
    throw Error('Inconsistent reviewed operation or capture location');
  }
  if (through !== undefined && (!Number.isSafeInteger(through) || through < 1 || through > records.length)) {
    throw Error('Invalid retirement journal checkpoint');
  }
  const history = records.slice(0, through ?? records.length);
  return {tx, descriptor, request, name, prepared, last: history.at(-1), ...disposition(history, request.removal)};
}

function tree(repo, commit, expected) {
  let treeId, entries;
  try {
    if (git(repo, ['cat-file', '-t', commit]).toString().trim() !== 'commit') throw Error();
    treeId = git(repo, ['rev-parse', commit + '^{tree}']).toString().trim();
    entries = git(repo, ['ls-tree', '-rz', treeId]).toString().split('\0').filter(Boolean);
  } catch { throw Error('Required local Git commit or tree unavailable'); }
  if (!gitId.test(treeId) || (expected && treeId !== expected)) throw Error('Git tree differs from the transaction');
  const files = new Map();
  for (const entry of entries) {
    const match = /^(?:100644|100755) blob ([a-f0-9]{40})\t([^\n]+)$/.exec(entry);
    if (!match) throw Error('Unsupported Git tree entry');
    files.set(match[2], match[1]);
  }
  return {treeId, files};
}

function gitEvidence(repo, op) {
  const parent = tree(repo, op.tx.parent);
  if (hash(canonical({parent: op.tx.parent, tree: parent.treeId})) !== op.tx.foundationId) {
    throw Error('Git parent differs from the sealed foundation');
  }
  const committed = op.accepted ? tree(repo, op.tx.commit, op.tx.tree) : null;
  return {parent: parent.files, committed: committed?.files, commits: [op.tx.parent, ...(committed ? [op.tx.commit] : [])]};
}

function verifyBlobs(repo, files) {
  const expected = new Map();
  for (const f of files) {
    if (f.git) expected.set(f.blob, f);
    else if (typeof f.bytes !== 'string' || hash(Buffer.from(f.bytes, 'base64')) !== f.sha256) {
      throw Error('Retained local evidence differs from the capture');
    }
  }
  if (!expected.size) return;
  let bytes;
  try { bytes = git(repo, ['cat-file', '--batch'], [...expected.keys()].join('\n') + '\n'); }
  catch { throw Error('Required local Git blobs unavailable'); }
  let at = 0;
  for (const [id, f] of expected) {
    const end = bytes.indexOf(10, at);
    const size = Number(bytes.subarray(at, end).toString().split(' ')[2]);
    if (end === -1 || bytes.subarray(at, end).toString() !== id + ' blob ' + f.size ||
        size !== f.size || bytes[end + 1 + size] !== 10 ||
        hash(bytes.subarray(end + 1, end + 1 + size)) !== f.sha256) {
      throw Error('Required Git blob missing or inconsistent');
    }
    at = end + 2 + size;
  }
  if (at !== bytes.length) throw Error('Unexpected Git blob output');
}

function inventory(repo, op, evidence, capture, automatic) {
  const files = [];
  let localBytes = 0;
  let tagged = false;
  const allocated = capture.scan((rel, bytes) => {
    if (rel !== marker) safePath(rel);
    if (rel === marker) tagged = bytes.toString() === markerText(op.tx.operationId);
    const blob = oid('blob', bytes);
    const git = evidence.parent.get(rel) === blob ? 'parent' :
      evidence.committed?.get(rel) === blob ? 'commit' : null;
    if (!git) {
      localBytes += bytes.length;
      if (localBytes > 24 * 1024 * 1024) throw Error('Local-only capture evidence exceeds the retirement limit');
    }
    files.push({path: rel, size: bytes.length, sha256: hash(bytes), ...(git ? {git, blob} : {bytes: bytes.toString('base64')})});
  });
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const captured = new Map(files.map(f => [f.path, f.sha256]));
  const {request, descriptor} = op;
  if (captured.get(request.selected) !== request.expectedSourceHash ||
      Object.entries(request.expectedAssets || {}).some(([p, h]) => captured.get(p) !== h) ||
      (request.companions || []).some(p => captured.get(p) !== descriptor.plan.manifest.exactChanges.find(c => c.path === p)?.after) ||
      (!request.removal && captured.get('PUBLICATION-CAPTURE.json') !== hash('{"publicationCapture":true}\n'))) {
    throw Error('Capture differs from its reviewed inputs');
  }
  if (automatic && (!automaticName.test(op.name) || !tagged)) throw Error('Historical capture requires separate operator approval');
  verifyBlobs(repo, files);
  return {files, allocated, localBytes};
}

function snapshot(journal, op) {
  const p = op.descriptor.snapshot;
  const parent = path.join(path.dirname(journal.root), 'snapshots');
  if (path.dirname(p) !== parent || !/^(?:[a-f0-9]{64}|removal-[A-Za-z0-9]+)$/.test(path.basename(p))) {
    throw Error('Unsafe retained snapshot location');
  }
  require('./engine/transaction-engine.cjs').snapshotBytes(op.descriptor.plan, p);
}

function ownCapture(journal, op) {
  for (const id of fs.readdirSync(journal.root).filter(n => operationId.test(n) && n !== op.tx.operationId)) {
    const {prepared} = journal.read(id);
    if ([prepared.descriptor.localRoot, prepared.descriptor.plan.request.localRoot].includes(op.descriptor.localRoot)) {
      throw Error('Capture is referenced by another journal');
    }
  }
}

function assessment(repo, journal, op, capture, automatic) {
  if (!capture) throw Error('Capture is missing without a durable retirement intent');
  // New workspaces are assigned one operation by the exclusive handoff marker.
  // Historical workspaces need an explicit check against the older journals.
  if (!automatic) ownCapture(journal, op);
  snapshot(journal, op);
  const evidence = gitEvidence(repo, op);
  const {files, allocated, localBytes} = inventory(repo, op, evidence, capture, automatic);
  const body = {
    version: 1, mode: automatic ? 'automatic' : 'operator', operation: op.tx.operationId,
    capture: op.name, directory: capture.identity, state: op.state, checkpoint: op.last.sequence + 1,
    journal: op.prepared.integrity, transition: op.last.integrity, transaction: op.tx.digest,
    plan: op.tx.planId, parent: op.tx.parent, intendedCommit: op.tx.commit, tree: op.tx.tree,
    pins: evidence.commits, snapshot: op.descriptor.plan.payload.map(({path, hash}) => ({path, hash})),
    allocated, localBytes, files
  };
  return {...body, integrity: hash(canonical(body))};
}

function syncDirectory(root) {
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function metadata(journal, id, kind) {
  if (!operationId.test(id)) throw Error('Invalid retirement operation');
  const root = retirementRoot(journal);
  for (const dir of [root, path.join(root, kind)]) {
    const s = fs.lstatSync(dir, {throwIfNoEntry: false});
    if (s && (!s.isDirectory() || s.uid !== process.getuid() || s.mode & 0o077)) {
      throw Error('Unsafe retirement evidence directory');
    }
  }
  return path.join(root, kind, id + '.json');
}

function assertCaptureAvailable(journal, id) {
  for (const kind of ['pending', 'completed']) {
    if (fs.lstatSync(metadata(journal, id, kind), {throwIfNoEntry: false})) {
      throw Error('Publication capture has entered retirement');
    }
  }
}

function loadRecord(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.mode & 0o077 || st.size > 40 * 1024 * 1024) {
      throw Error('Unsafe retirement evidence');
    }
    const record = JSON.parse(fs.readFileSync(fd));
    const {integrity, ...body} = record;
    if (record.version !== 1 || hash(canonical(body)) !== integrity) throw Error('Retirement evidence integrity failure');
    return record;
  } finally { fs.closeSync(fd); }
}

function pin(repo, commits, create) {
  for (const id of commits) {
    if (!gitId.test(id)) throw Error('Invalid Git evidence reference');
    const ref = pinName(id);
    if (create) {
      try {
        git(repo, ['-c', 'core.fsync=reference', '-c', 'core.fsyncMethod=fsync', 'update-ref', ref, id, '0'.repeat(40)]);
      } catch { /* An exact existing pin is allowed. */ }
    }
    let actual;
    try { actual = git(repo, ['rev-parse', '--verify', ref]).toString().trim(); }
    catch { throw Error('Could not establish a durable local Git evidence reference'); }
    if (actual !== id) throw Error('Git evidence reference differs from the sealed object');
  }
}

function warn() {
  process.emitWarning('Publication capture retirement deferred', {code: 'PUBLISHING_RETIREMENT'});
}

// Caller holds the publisher lock. Operator approvals are tied to the exact preflight evidence.
function retire(repo, journal, id, approval) {
  const pending = metadata(journal.root, id, 'pending'), completed = metadata(journal.root, id, 'completed');
  const previous = loadRecord(pending), done = loadRecord(completed);
  const automatic = approval === undefined;
  if (previous && done) throw Error('Conflicting retirement records');
  const stored = previous || done;
  if (stored && (stored.mode !== (automatic ? 'automatic' : 'operator') ||
      (!automatic && stored.integrity !== approval))) throw Error('Wrong retirement approval');
  const op = operation(journal, id, stored?.checkpoint);
  if (!op.eligible) return {state: op.state, retired: false};
  if (automatic && !automaticName.test(op.name)) return {state: 'historical capture requires approval', retired: false};
  if (stored && (stored.operation !== id || stored.capture !== op.name || stored.journal !== op.prepared.integrity ||
      stored.transition !== op.last.integrity || stored.transaction !== op.tx.digest ||
      canonical(stored.pins) !== canonical([op.tx.parent, ...(op.accepted ? [op.tx.commit] : [])]))) {
    throw Error('Retirement evidence disagrees with the journal');
  }
  if (done) {
    if (fs.lstatSync(op.descriptor.localRoot, {throwIfNoEntry: false})) throw Error('Retired capture path was recreated');
    pin(repo, done.pins, false);
    return {state: op.state, retired: true};
  }
  return withCapture(captureRoot(journal.root), op.name, true, (capture, syncCaptureRoot) => {
    let record = previous;
    if (!record) {
      record = assessment(repo, journal, op, capture, automatic);
      if (!automatic && approval !== record.integrity) throw Error('Retirement evidence changed; repeat the dry run');
      pin(repo, record.pins, true);
      const dir = privateRoot(path.dirname(pending));
      privateRoot(path.dirname(completed));
      syncDirectory(path.dirname(dir));
      syncDirectory(path.dirname(path.dirname(dir)));
      const stage = path.join(dir, '.intent-' + crypto.randomUUID());
      try {
        writeExclusive(stage, record);
        fs.linkSync(stage, pending);
        syncDirectory(dir);
      } finally {
        if (fs.lstatSync(stage, {throwIfNoEntry: false})) fs.unlinkSync(stage);
      }
    } else {
      if (!automatic) ownCapture(journal, op);
      snapshot(journal, op);
      pin(repo, record.pins, false);
      verifyBlobs(repo, record.files);
      if (capture) {
        if (canonical(capture.identity) !== canonical(record.directory)) throw Error('Retiring capture directory was replaced');
        const expected = new Map(record.files.map(f => [f.path, f.sha256]));
        capture.scan((rel, bytes) => {
          if (expected.get(rel) !== hash(bytes)) throw Error('Retiring capture changed after durable intent');
        });
      }
    }
    syncDirectory(path.dirname(pending));
    if (capture) capture.remove();
    syncCaptureRoot();
    fs.renameSync(pending, completed);
    syncDirectory(path.dirname(completed));
    syncDirectory(path.dirname(pending));
    return {state: op.state, retired: true, allocated: record.allocated};
  });
}

function dryRun(repo, journal) {
  return fs.readdirSync(journal.root).filter(n => operationId.test(n)).sort().map(id => {
    try {
      const op = operation(journal, id);
      const result = {operation: id, capture: op.name, state: op.state, eligible: false};
      if (!op.eligible) return result;
      const pending = loadRecord(metadata(journal.root, id, 'pending'));
      if (pending) return {...result, reason: 'durable retirement intent already exists', approval: pending.integrity};
      if (loadRecord(metadata(journal.root, id, 'completed'))) return {...result, reason: 'already retired'};
      const record = withCapture(captureRoot(journal.root), op.name, false, capture => assessment(repo, journal, op, capture, false));
      return {...result, eligible: true, allocated: record.allocated, localBytes: record.localBytes,
        recordBytes: Buffer.byteLength(canonical(record) + '\n'),
        localFiles: record.files.filter(f => !f.git).map(f => [f.path, f.size]), gitFiles: record.files.filter(f => f.git).length,
        parent: record.parent, commit: record.intendedCommit, approval: record.integrity};
    } catch (error) { return {operation: id, eligible: false, reason: error.message}; }
  });
}

// Caller holds the publisher lock. Only version-tagged future captures and automatic intents qualify.
function sweep(repo, journal) {
  const pending = path.join(retirementRoot(journal.root), 'pending');
  const ids = new Set();
  if (fs.lstatSync(pending, {throwIfNoEntry: false})) {
    metadata(journal.root, '0'.repeat(64), 'pending');
    for (const name of fs.readdirSync(pending)) {
      if (/^\.intent-[a-f0-9-]{36}$/.test(name)) fs.unlinkSync(path.join(pending, name));
      const id = name.slice(0, -5);
      if (operationId.test(id) && name === id + '.json' && loadRecord(metadata(journal.root, id, 'pending'))?.mode === 'automatic') ids.add(id);
    }
  }
  for (const name of fs.readdirSync(captureRoot(journal.root))) {
    if (!automaticName.test(name)) continue;
    try {
      const file = path.join(captureRoot(journal.root), name, marker);
      if (fs.realpathSync(path.dirname(file)) !== path.dirname(file)) continue;
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size !== 79) continue;
        const match = /^retirement-v1 ([a-f0-9]{64})\n$/.exec(fs.readFileSync(fd, 'utf8'));
        if (match && !loadRecord(metadata(journal.root, match[1], 'pending'))) ids.add(match[1]);
      } finally { fs.closeSync(fd); }
    } catch (e) { if (e.code !== 'ENOENT') warn(); }
  }
  for (const id of ids) {
    try { retire(repo, journal, id); } catch { warn(); }
  }
}

module.exports = {assertCaptureAvailable, dryRun, retire, sweep};
