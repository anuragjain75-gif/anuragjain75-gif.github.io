'use strict';

// Local storage maintenance only. This command does not contact a provider.
const path = require('node:path');
const {Journal} = require('./engine/operation-journal.cjs');
const {defaultStateRoot} = require('./private-scratch.cjs');
const {locked} = require('./process-lock.cjs');
const {dryRun, retire} = require('./capture-retirement.cjs');

async function main(args) {
  const repo = path.resolve(__dirname, '../..');
  const journal = new Journal(path.join(defaultStateRoot(), 'journals'));
  if (args.length === 1 && args[0] === '--dry-run') {
    console.log(JSON.stringify(dryRun(repo, journal), null, 2));
    return;
  }
  if (args.length !== 3 || args[0] !== '--apply' ||
      args.slice(1).some(x => !/^[a-f0-9]{64}$/.test(x))) {
    throw Error('Usage: node scripts/publishing/retire-captures.cjs --dry-run | --apply OPERATION_ID APPROVAL_HASH');
  }
  const result = await locked(journal.root, 'capture-retirement', () => retire(repo, journal, args[1], args[2]));
  if (!result.retired) throw Error('Capture retained: ' + result.state);
  console.log(JSON.stringify(result));
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
