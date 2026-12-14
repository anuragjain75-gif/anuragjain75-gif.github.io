'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const {privateRoot} = require('./private-scratch.cjs');

const directory = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const managed = /^(hugo|capture|removal)-work-([a-f0-9-]{36})-(\d+)-(\d+)-[A-Za-z0-9]{6}$/;
const retained = '.journal-handoff';
const at = (fd, name = '') => '/proc/self/fd/' + fd + '/' + name;

function start(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
    return null;
  }
}

function openParent(root) {
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root) throw Error('Unsafe workspace parent');
  privateRoot(root);
  let fd = fs.openSync('/', directory);
  try {
    for (const part of root.slice(1).split('/')) {
      const child = fs.openSync(at(fd, part), directory);
      fs.closeSync(fd);
      fd = child;
    }
    const st = fs.fstatSync(fd);
    if (st.uid !== process.getuid() || st.mode & 0o077) throw Error('Workspace parent is not private');
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function lease(fd) {
  // The same open description is inherited by Hugo or the card renderer.
  const result = spawnSync('/usr/bin/flock', ['-n', '-E', '75', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd]
  });
  if (result.status === 75) return false;
  if (result.status !== 0) throw result.error || Error('Workspace lease unavailable');
  return true;
}

function remove(parent, name, fd, device) {
  const st = fs.fstatSync(fd);
  const entry = fs.lstatSync(at(parent, name));
  if (st.ino !== entry.ino || st.dev !== entry.dev || st.dev !== device ||
      st.uid !== process.getuid()) throw Error('Workspace directory was replaced or crossed a filesystem');
  for (const child of fs.readdirSync(at(fd), {withFileTypes: true})) {
    if (!child.isDirectory()) {
      fs.unlinkSync(at(fd, child.name));
      continue;
    }
    const childFd = fs.openSync(at(fd, child.name), directory);
    try { remove(fd, child.name, childFd, device); } finally { fs.closeSync(childFd); }
  }
  fs.rmdirSync(at(parent, name));
}

function bestEffort(action) {
  try { action(); } catch (error) {
    if (error.code !== 'ENOENT') {
      process.emitWarning('Deferred publishing workspace cleanup (' +
        (error.code || 'unsafe workspace') + ')', {code: 'PUBLISHING_CLEANUP'});
    }
  }
}

function createWorkspace(parent, kind) {
  if (!['hugo', 'capture', 'removal'].includes(kind)) throw Error('Unsupported publishing workspace kind');
  const parentFd = openParent(parent);
  let fd;
  let name;
  try {
    const owner = start(process.pid);
    if (!/^\d+$/.test(owner)) throw Error('Workspace owner identity unavailable');
    name = path.basename(fs.mkdtempSync(at(parentFd, kind + '-work-' + boot + '-' + process.pid + '-' + owner + '-')));
    fd = fs.openSync(at(parentFd, name), directory);
    if (!lease(fd)) throw Error('Workspace is already leased');
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.closeSync(parentFd);
    throw error;
  }
  let keep = false;
  return {
    root: path.join(parent, name),
    fd,
    handoff() {
      // The journal can become durable even if its caller never receives a result.
      keep = true;
      const marker = fs.openSync(at(fd, retained), 'wx', 0o600);
      try { fs.fsyncSync(marker); } finally { fs.closeSync(marker); }
      fs.fsyncSync(fd);
      fs.fsyncSync(parentFd);
    },
    close() {
      bestEffort(() => {
        try {
          if (!keep) remove(parentFd, name, fd, fs.fstatSync(parentFd).dev);
        } finally {
          fs.closeSync(fd);
          fs.closeSync(parentFd);
        }
      });
    }
  };
}

// Call only after acquiring the publisher lock. Legacy and handed-off directories are retained.
function reclaimWorkspaces(state) {
  for (const [group, kinds] of [['builds', ['hugo']], ['captures', ['capture', 'removal']]]) {
    bestEffort(() => {
      const parentFd = openParent(path.join(state, group));
      try {
        for (const entry of fs.readdirSync(at(parentFd), {withFileTypes: true})) {
          const match = managed.exec(entry.name);
          if (!entry.isDirectory() || !match || !kinds.includes(match[1])) continue;
          bestEffort(() => {
            if (match[2] === boot && start(match[3]) === match[4]) return;
            const fd = fs.openSync(at(parentFd, entry.name), directory);
            try {
              const st = fs.fstatSync(fd);
              if (st.uid !== process.getuid() || st.mode & 0o077) return;
              if (fs.lstatSync(at(fd, retained), {throwIfNoEntry: false}) || !lease(fd)) return;
              remove(parentFd, entry.name, fd, fs.fstatSync(parentFd).dev);
            } finally { fs.closeSync(fd); }
          });
        }
      } finally { fs.closeSync(parentFd); }
    });
  }
}

module.exports = {createWorkspace, reclaimWorkspaces, lease};
