import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {runInNewContext} from 'node:vm';

const source = fs.readFileSync(new URL('../../scripts/editor-api.js', import.meta.url), 'utf8');
const sections = ['essays', 'fragments', 'paintings', 'people', 'works',
  'ideas', 'traditions', 'places', 'journeys'];

test('the library keeps Hugo paths across all sections and reflects external changes', t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'desk-inventory-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const fixture = (relative, contents) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), {recursive: true});
    fs.writeFileSync(path.join(root, relative), contents);
  };
  const entry = (name, draft = false) => `---\ntitle: "${name}"\ndraft: ${draft}\n---\n\nExample.\n`;
  const config = 'baseURL = "https://example.invalid/"\n';
  fixture('hugo.toml', config);
  const paths = sections.map((section, index) =>
    `content/${section}/sample${index % 2 ? '.md' : '/index.md'}`);
  paths.forEach((name, index) => fixture(name, entry(sections[index], index === 0)));
  fixture('content/essays/_index.md', entry('Essays'));
  fixture('content/about.md', entry('Outside the library'));
  const code = source.slice(source.indexOf('function listHugoPermalinks()'),
    source.indexOf('function readRequestBody(')) +
    source.slice(source.indexOf('function listLocalDocuments('),
      source.indexOf('async function listGitHubDocuments('));
  const {listLocalDocuments, listHugoPermalinks} = runInNewContext(code +
    '\n({listLocalDocuments,listHugoPermalinks})', {
    __dirname: path.join(root, 'scripts'), nodePath: path, execFileSync, process, URL, fs,
    assertSafeHugoContent() {},
    directory: relative => ({path: path.join(root, relative), close() {}}),
    snapshot: name => ({bytes: fs.readFileSync(name), close() {}}),
  });
  const catalogue = () => listHugoPermalinks();
  assert.deepEqual(Array.from(listLocalDocuments(), row => row.path), paths);
  const original = catalogue();
  paths.forEach((name, i) => assert.equal(original.get(name), `/${sections[i]}/sample/`));
  const drafts = () => execFileSync('hugo', ['list', 'drafts'], {cwd: root, encoding: 'utf8'});
  assert.ok(drafts().includes(paths[0]));
  fixture(paths[0], entry('Externally saved essay'));
  assert.ok(!drafts().includes(paths[0]));
  assert.equal(listLocalDocuments()[0].title, 'Externally saved essay');

  const created = 'content/people/new.md';
  const renamed = 'content/people/renamed.md';
  fixture(created, entry('New person'));
  assert.equal(catalogue().get(created), '/people/new/');
  fs.renameSync(path.join(root, created), path.join(root, renamed));
  const afterRename = catalogue();
  assert.equal(afterRename.has(created), false);
  assert.equal(afterRename.get(renamed), '/people/renamed/');
  fixture('hugo.toml', config + '[permalinks]\npeople = "/profiles/:slug/"\n');
  assert.equal(catalogue().get(renamed), '/profiles/new-person/');
  fs.unlinkSync(path.join(root, renamed));
  assert.equal(listLocalDocuments().some(row => row.path === renamed), false);
  assert.equal(catalogue().has(renamed), false);
  fixture(renamed, entry('Recovered person'));
  assert.equal(catalogue().get(renamed), '/profiles/recovered-person/');
});
