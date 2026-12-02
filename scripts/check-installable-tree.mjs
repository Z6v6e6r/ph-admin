#!/usr/bin/env node
/**
 * LEVEL-07 installability gate.
 *
 * A checkout of this repository must be installable from source alone: `npm ci` may only
 * write inside the repository and the build must never depend on a dependency tree that
 * lives outside it. A committed `node_modules` symlink silently satisfied that for the
 * author of a branch while breaking every clean checkout, so this gate fails closed on:
 *
 *   1. a tracked path under `node_modules` (the tree belongs to the package, not to git);
 *   2. a tracked symlink whose target resolves outside the repository root, or dangles;
 *   3. a working-tree `node_modules` that is a symlink instead of a real directory;
 *   4. a missing, unreadable, or out-of-sync `package-lock.json`.
 *
 * Exit code 0 means the tree can be installed reproducibly with `npm ci`.
 * Run with `--json` for a machine-readable report.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

const rootDir = resolve(process.cwd());
const wantJson = process.argv.includes('--json');
const problems = [];
const notes = [];

const fail = (code, message, detail) => {
  problems.push({ code, message, ...(detail ? { detail } : {}) });
};

const git = (args) => {
  return execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
};

const insideRepo = (absolutePath) => {
  const rel = relative(rootDir, absolutePath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

// 1-2. Tracked entries: no node_modules tree, no symlink escaping the repository.
let tracked = [];
try {
  tracked = git(['ls-files', '-s', '-z'])
    .split('\u0000')
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      const meta = entry.slice(0, tab).split(' ');
      return { mode: meta[0], objectId: meta[1], path: entry.slice(tab + 1) };
    });
} catch (error) {
  fail('GIT_UNAVAILABLE', 'git ls-files failed; the installability gate needs the tracked tree', String(error.message));
}

for (const entry of tracked) {
  const segments = entry.path.split('/');
  if (segments[0] === 'node_modules' || segments.includes('node_modules')) {
    fail(
      'TRACKED_NODE_MODULES',
      `tracked dependency tree: ${entry.path}`,
      'node_modules must stay untracked; a clean checkout has to obtain dependencies with npm ci.'
    );
  }
  if (entry.mode !== '120000') continue;

  const absolute = join(rootDir, entry.path);
  let stats;
  try {
    stats = lstatSync(absolute);
  } catch {
    fail('SYMLINK_MISSING', `tracked symlink is absent from the working tree: ${entry.path}`);
    continue;
  }
  if (!stats.isSymbolicLink()) {
    fail(
      'SYMLINK_REPLACED',
      `tracked symlink was replaced by a ${stats.isDirectory() ? 'directory' : 'file'}: ${entry.path}`,
      'remove the entry from the index (git rm --cached) instead of overwriting it locally.'
    );
    continue;
  }
  const target = readlinkSync(absolute);
  const resolved = resolve(rootDir, isAbsolute(target) ? target : join(absolute, '..', target));
  if (!insideRepo(resolved)) {
    fail(
      'SYMLINK_ESCAPES_REPO',
      `tracked symlink points outside the repository: ${entry.path} -> ${target}`,
      'the checkout would only work on a machine that has this exact external path.'
    );
    continue;
  }
  if (!existsSync(resolved)) {
    fail(
      'SYMLINK_DANGLING',
      `tracked symlink dangles: ${entry.path} -> ${target}`,
      'a clean checkout must not depend on an artifact that is created elsewhere.'
    );
    continue;
  }
  notes.push(`tracked symlink inside the repository: ${entry.path} -> ${target}`);
}

// 3. Working-tree dependency tree must be real, not a redirect to another checkout.
const localNodeModules = join(rootDir, 'node_modules');
if (existsSync(localNodeModules) || isSymlink(localNodeModules)) {
  if (isSymlink(localNodeModules)) {
    const target = readlinkSync(localNodeModules);
    fail(
      'LINKED_NODE_MODULES',
      `working-tree node_modules is a symlink -> ${target}`,
      'npm ci would delete or write through the link; use a real directory inside the checkout.'
    );
  }
}

function isSymlink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

// 4. The lockfile has to exist and describe the same package as package.json.
const packagePath = join(rootDir, 'package.json');
const lockPath = join(rootDir, 'package-lock.json');
let manifest = null;
let lock = null;
try {
  manifest = JSON.parse(readFileSync(packagePath, 'utf8'));
} catch (error) {
  fail('PACKAGE_JSON_UNREADABLE', 'package.json is missing or invalid', String(error.message));
}
try {
  lock = JSON.parse(readFileSync(lockPath, 'utf8'));
} catch (error) {
  fail(
    'LOCKFILE_UNREADABLE',
    'package-lock.json is missing or invalid',
    `npm ci needs a committed lockfile: ${error.message}`
  );
}

if (lock) {
  const lockfileVersion = Number(lock.lockfileVersion);
  if (!Number.isFinite(lockfileVersion) || lockfileVersion < 2) {
    fail('LOCKFILE_VERSION', `package-lock.json lockfileVersion=${lock.lockfileVersion}; version 2 or newer is required`);
  }
  const lockRoot = lock.packages && lock.packages[''];
  if (!lockRoot) {
    fail('LOCKFILE_ROOT', 'package-lock.json has no root package entry; regenerate it with npm install --package-lock-only');
  } else if (manifest) {
    if (lockRoot.name !== manifest.name || lockRoot.version !== manifest.version) {
      fail(
        'LOCKFILE_MISMATCH',
        `lockfile root ${lockRoot.name}@${lockRoot.version} does not match package.json ${manifest.name}@${manifest.version}`,
        'run npm install --package-lock-only to resynchronise the lockfile.'
      );
    }
  }
  const rootDeps = (lock.packages || {})[''] || {};
  for (const [name, spec] of Object.entries({ ...(rootDeps.dependencies || {}), ...(rootDeps.devDependencies || {}) })) {
    if (typeof spec === 'string' && (spec.startsWith('file:') || spec.startsWith('link:'))) {
      fail(
        'LOCKFILE_PATH_DEPENDENCY',
        `dependency ${name} resolves from a path (${spec})`,
        'path dependencies are not portable; publish or pin a version instead.'
      );
    }
  }
}

const report = {
  ok: problems.length === 0,
  rootDir,
  trackedFiles: tracked.length,
  nodeModules: isSymlink(localNodeModules) ? 'symlink' : existsSync(localNodeModules) ? 'directory' : 'absent',
  lockfile: existsSync(lockPath) ? relative(rootDir, lockPath) : null,
  lockfileVersion: lock ? lock.lockfileVersion : null,
  package: manifest ? `${manifest.name}@${manifest.version}` : null,
  problems,
  notes
};

if (wantJson) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else if (report.ok) {
  process.stdout.write(
    `installable tree OK: ${report.trackedFiles} tracked files, node_modules=${report.nodeModules}, ` +
      `${report.package} with lockfileVersion=${report.lockfileVersion}\n`
  );
  for (const note of notes) process.stdout.write(`note: ${note}\n`);
} else {
  process.stderr.write(`installable tree FAILED (${problems.length} problem(s)):\n`);
  for (const problem of problems) {
    process.stderr.write(`  - [${problem.code}] ${problem.message}\n`);
    if (problem.detail) process.stderr.write(`    ${problem.detail}\n`);
  }
}

process.exit(report.ok ? 0 : 1);
