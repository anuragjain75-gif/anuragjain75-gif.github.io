const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');

const api = readFileSync(join(__dirname, '../../scripts/editor-api.js'), 'utf8');
const begin = api.indexOf('function serveWritingDesk(');
const end = api.indexOf('const server = http.createServer', begin);
assert.ok(begin >= 0 && end > begin);

function proxy(path, {status = 200, host = 'localhost:1314', method = 'GET', upstreamPath = path} = {}) {
  let response;
  let requested = false;
  const upstream = new EventEmitter();
  upstream.setTimeout = upstream.destroy = () => {};
  const http = {
    get(options, callback) {
      requested = true;
      assert.equal(options.path, upstreamPath);
      assert.equal(options.hostname, '127.0.0.1');
      const source = new EventEmitter();
      source.statusCode = status;
      source.headers = {'content-type': 'image/png'};
      source.resume = source.pipe = () => {};
      callback(source);
      return upstream;
    },
  };
  const serve = runInNewContext(api.slice(begin, end) + '\nserveWritingDesk', {URL, http});
  const res = new EventEmitter();
  res.writeHead = (code, headers) => { response = {code, headers}; };
  res.end = () => {};
  const handled = serve({method, url: path, headers: {host}}, res);
  return {handled, requested, ...response};
}

const bundle = '/js/editor-test-local.' + 'a'.repeat(64) + '.js';

test('only the matching fingerprinted editor bundle is delivered as immutable', () => {
  const {handled, code, headers} = proxy(bundle);
  assert.equal(handled, true);
  assert.equal(code, 200);
  assert.equal(headers['Cache-Control'], 'private, max-age=31536000, immutable');
  assert.equal(headers['Content-Type'], 'text/javascript');
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.match(headers['Content-Security-Policy'], /script-src 'self'/);
});

test('missing fingerprinted bundles are not cached', () => {
  const {code, headers} = proxy(bundle, {status: 404});
  assert.equal(code, 404);
  assert.equal(headers['Cache-Control'], 'no-store');
});

test('the canonical page proxies Hugo HTML with no-store, including with a query', () => {
  for (const path of ['/writing-desk/', '/writing-desk/?tag=one&tag=two']) {
    const {handled, requested, code, headers} = proxy(path, {upstreamPath: '/editor-test/'});
    assert.equal(handled, true);
    assert.equal(requested, true);
    assert.equal(code, 200);
    assert.equal(headers['Content-Type'], 'text/html; charset=utf-8');
    assert.equal(headers['Cache-Control'], 'no-store');
  }
});

test('old and slashless bookmarks redirect directly with the original query', () => {
  const query = '?tag=one&tag=two&return=%2fSome%20Path';
  for (const path of ['/editor-test/', '/editor-test', '/writing-desk']) {
    const {handled, requested, code, headers} = proxy(path + query);
    assert.equal(handled, true);
    assert.equal(requested, false);
    assert.equal(code, 308);
    assert.equal(headers.Location, '/writing-desk/' + query);
    assert.equal(headers['Cache-Control'], 'no-store');
  }
  assert.equal(proxy('/editor-test/').headers.Location, '/writing-desk/');
  assert.equal(proxy('/editor-test/', {host: '127.0.0.1:1314'}).code, 308);
  assert.equal(proxy('/editor-test/', {host: 'example.invalid'}).handled, false);
  assert.equal(proxy('/editor-test/', {method: 'POST'}).handled, false);
});

test('legacy scripts and manuscript images keep their no-store policy', () => {
  for (const path of ['/js/editor-test.js', '/css/style.min.ab12.css',
    '/essays/example/images/manuscript.png']) {
    assert.equal(proxy(path).headers['Cache-Control'], 'no-store', path);
  }
});

test('lookalike paths and private routes cannot enter the immutable asset handler', () => {
  for (const path of [bundle + '?extra=1', bundle.replace('a'.repeat(64), 'ab12'),
    '//editor-test/', '/other/../editor-test/', '/editor-test/?query#fragment',
    '/api/documents', '/api/document?path=content/essays/example/index.md',
    '/publishing/status', '/js/unrelated.' + 'a'.repeat(64) + '.js']) {
    assert.equal(proxy(path).handled, false, path);
  }
  assert.equal(proxy(bundle, {host: 'example.invalid'}).handled, false);
  assert.equal(proxy(bundle, {method: 'POST'}).handled, false);
});
