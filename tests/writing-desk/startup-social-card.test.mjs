import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

const editor = readFileSync(new URL('../../assets/js/editor-test.js', import.meta.url), 'utf8');
const api = readFileSync(new URL('../../scripts/editor-api.js', import.meta.url), 'utf8');
const sha = 'LOCAL:' + 'a'.repeat(64);
const path = 'content/essays/example/index.md';
function between(source, start, end) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  return source.slice(first, last);
}

function browser() {
  const requests = [];
  const context = {
    AbortSignal, apiBase: 'http://localhost:1314', privateDesk: true,
    documentPath: path, documentSha: sha, documentLoading: false,
    acknowledgedDiskKnown: true, pendingSave: null, metadataView: null,
    imageInsertionBusy: false, documentIsLocal: true, richEditor: {}, saveValidationError: null,
    saveSafety: {state: () => ({canRetry: true})},
    getPreviewState: () => ({url: 'http://localhost:1313/essays/example/'}),
    dirty: false, renderSaveStatus() {},
    fetch(url, options) {
      return new Promise((resolve, reject) => requests.push({url, options, resolve, reject}));
    },
  };
  context.hasUnsavedBufferChanges = () => context.dirty;
  const controls = runInNewContext([
    between(editor, 'function publishEligibility()', 'let pendingSave ='),
    between(editor, 'let deleteView=', 'async function deletionRequest('),
    between(editor, 'let socialCardResult=', 'function renderSocialCard()'),
    '({checkSavedSocialCard, resetSocialCard, publishEligibility, deletionBlocked,',
    '  invalidate: () => {activeSocialCardCheck.invalidated = true;},',
    '  result: () => socialCardResult, busy: () => socialCardBusy})',
  ].join('\n'), context);
  return Object.assign(controls, {context, requests});
}

function success(request, revision = sha) {
  request.resolve({ok: true, json: async () => ({ok: true, socialCard: {status: 'current', revision}})});
}

test('a delayed check carries the saved revision and gates publication and deletion', async () => {
  const f = browser();
  const check = f.checkSavedSocialCard();
  assert.equal(f.requests[0].url, 'http://localhost:1314/api/social-card/check');
  assert.deepEqual(JSON.parse(f.requests[0].options.body), {path, sha});
  assert.equal(f.result(), null);
  assert.equal(f.publishEligibility().eligible, false);
  assert.ok(f.deletionBlocked());
  assert.equal(f.context.getPreviewState().url, 'http://localhost:1313/essays/example/');
  success(f.requests[0]);
  await check;
  assert.equal(f.result().status, 'current');
  assert.equal(f.publishEligibility().eligible, true);
  assert.equal(f.deletionBlocked(), '');
});

test('an unavailable or mismatched response stays unverified and releases the pending gate', async () => {
  const f = browser();
  let check = f.checkSavedSocialCard();
  f.requests[0].reject(Error('offline'));
  await check;
  assert.equal(f.result().status, 'failed');
  assert.equal(f.busy(), false);
  check = f.checkSavedSocialCard();
  success(f.requests[1], 'LOCAL:' + 'b'.repeat(64));
  await check;
  assert.equal(f.result().status, 'failed');
});

test('a delayed response cannot replace the status of a newly opened document', async () => {
  const f = browser();
  const first = f.checkSavedSocialCard();
  f.resetSocialCard();
  f.context.documentPath = 'content/paintings/other/index.md';
  const second = f.checkSavedSocialCard();
  success(f.requests[0]);
  await first;
  assert.ok(f.busy());
  assert.equal(f.result(), null);
  success(f.requests[1]);
  await second;
  assert.equal(f.result().status, 'current');
});

test('a check cannot report current after edits, even if those edits were undone', async () => {
  const f = browser();
  const check = f.checkSavedSocialCard();
  f.invalidate();
  success(f.requests[0]);
  await check;
  assert.equal(f.result(), null);
  assert.equal(f.busy(), false);
});

test('a previous check cannot overwrite a newer save acknowledgment', async () => {
  const f = browser();
  const check = f.checkSavedSocialCard();
  f.context.pendingSave = {};
  f.invalidate();
  f.context.documentSha = 'LOCAL:' + 'b'.repeat(64);
  f.resetSocialCard({status: 'updated', revision: f.context.documentSha});
  f.context.pendingSave = null;
  success(f.requests[0]);
  await check;
  assert.equal(f.result().status, 'updated');
  assert.equal(f.result().revision, f.context.documentSha);
});

test('manuscript response returns validated data without invoking the card worker', async () => {
  const handler = runInNewContext('(async (req,res) => {' +
    between(api, '  if (\n    req.method === "GET" &&\n    new URL(req.url, "http://localhost:1314").pathname === "/api/document"',
      '  res.writeHead(404, {"Content-Type": "application/json"});\n  res.end(JSON.stringify({error: "Not found"}));') + '})', {
    URL, isAllowedPath: () => true, readLocalFile: () => ({content: 'Saved', sha}),
    matter: () => ({data: {connections: []}}), readDocumentMetadata: () => ({type: 'essays'}),
    supportsSocialCard: () => true, socialCardJob() { throw Error('Card worker ran in manuscript route'); },
  });
  let response;
  await handler({method: 'GET', url: '/api/document?path=' + path}, {
    writeHead: code => assert.equal(code, 200),
    end: body => { response = JSON.parse(body); },
  });
  assert.deepEqual(response, {ok: true, path, sha, content: 'Saved', connections: [],
    metadata: {type: 'essays'}, checkSocialCard: true, local: true});
});

test('card endpoint rejects a revision changed before or during verification', async () => {
  let current = sha;
  let jobs = 0;
  let runJob = () => ({status: 'current', revision: sha});
  const handler = runInNewContext(
    between(api, 'function authorizeLocalJSON(', 'const publicationTarget=') +
    '(async (req,res) => {' +
    between(api, "  if(req.method==='POST'&&req.url==='/api/social-card/check')",
      "  if(req.method==='POST'&&req.url==='/api/social-card/retry')") + '})', {
    readRequestBody: async () => JSON.stringify({path, sha}),
    supportsSocialCard: () => true, readLocalFile: () => ({sha: current}),
    storageError: (statusCode, message) => Object.assign(Error(message), {statusCode}),
    socialCardJob(p, revision, check) {
      assert.deepEqual([p, revision, check], [path, sha, true]);
      jobs++;
      return runJob();
    },
  });
  async function request(origin = 'http://localhost:1314') {
    let status;
    await handler({method: 'POST', url: '/api/social-card/check',
      headers: {host:'localhost:1314', origin, 'content-type':'application/json'}},
      {writeHead: code => { status = code; }, end() {}});
    return status;
  }
  assert.equal(await request('https://elsewhere.invalid'), 403);
  assert.equal(jobs, 0);
  assert.equal(await request(), 200);
  current = 'LOCAL:' + 'b'.repeat(64);
  assert.equal(await request(), 409);
  assert.equal(jobs, 1);
  current = sha;
  runJob = () => { current = 'LOCAL:' + 'c'.repeat(64); return {status: 'current', revision: sha}; };
  assert.equal(await request(), 409);
  assert.equal(jobs, 2);
});
