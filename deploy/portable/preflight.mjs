#!/usr/bin/env node
/**
 * LEVEL-07 preflight for the portable CUP package.
 *
 * Runs on the target host, read-only, before any file is copied. It answers three
 * questions an operator must not guess:
 *
 *   1. which release is actually installed under <target>/current (sha, tree, build time);
 *   2. whether the installed release is the base the candidate was composed on;
 *   3. whether every runtime file of the preserved production surface (residency,
 *      subscriptions, payments, tournaments, games, ...) still exists in the package.
 *
 * It never contacts Viva, MongoDB, Node-RED or the network, and it never writes.
 *
 * Usage:
 *   node preflight.mjs --target /opt/ph-admin-cup [--expect-base <sha>] [--json]
 *                      [--allow-unknown-base] [--package <dir>] [--scope <file>]
 *
 * Exit codes: 0 ok, 2 usage, 3 installed base unknown, 4 base mismatch,
 *             5 preserved surface missing, 6 package manifest unreadable.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));

function arg(name, fallback = undefined) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
function has(name) {
  return process.argv.includes(name);
}
function fail(code, message, details = undefined) {
  const body = { ok: false, code, message, ...(details ? { details } : {}) };
  process.stdout.write(JSON.stringify(body, null, 2) + '\n');
  process.exit(code === 'USAGE' ? 2 : code);
}

const json = has('--json');
const target = arg('--target');
if (!target) fail('USAGE', '--target <dir> is required');
const packageDir = resolve(arg('--package', scriptDir));
const scopePath = resolve(arg('--scope', join(packageDir, 'release-scope.json')));
const expectBase = arg('--expect-base');
const allowUnknownBase = has('--allow-unknown-base');

const readJson = (path, code, what) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail(code, 'cannot read ' + what + ': ' + path, { error: String(error && error.message) });
  }
};

const packageManifestPath = join(packageDir, 'MANIFEST.json');
if (!existsSync(packageManifestPath)) fail(6, 'package MANIFEST.json is missing: ' + packageManifestPath);
const packageManifest = readJson(packageManifestPath, 6, 'package manifest');
if (!packageManifest.candidate || typeof packageManifest.candidate.sha !== 'string') {
  fail(6, 'package MANIFEST.json has no candidate.sha');
}
const scope = existsSync(scopePath) ? readJson(scopePath, 6, 'release scope') : {};

// --- 1. What is actually installed ---------------------------------------------------
const currentLink = join(target, 'current');
let installed = null;
let installedProblem = null;
if (!existsSync(currentLink)) {
  installedProblem = 'TARGET_CURRENT_MISSING';
} else {
  let currentDir;
  try {
    currentDir = realpathSync(currentLink);
  } catch (error) {
    currentDir = null;
    installedProblem = 'TARGET_CURRENT_UNRESOLVED';
  }
  if (currentDir) {
    const markerPath = join(currentDir, 'MANIFEST.json');
    const shaPath = join(currentDir, '.release-sha');
    if (existsSync(markerPath)) {
      const marker = readJson(markerPath, 6, 'installed manifest');
      installed = {
        source: 'MANIFEST.json',
        releaseDir: currentDir,
        baseSha: marker.candidate ? marker.candidate.sha : null,
        baseTree: marker.candidate ? marker.candidate.tree ?? null : null,
        releaseId: marker.package ? marker.package.directory ?? null : null,
        builtAt: marker.build ? marker.build.builtAt ?? null : null,
        pins: marker.pins ?? {}
      };
    } else if (existsSync(shaPath)) {
      installed = {
        source: '.release-sha',
        releaseDir: currentDir,
        baseSha: readFileSync(shaPath, 'utf8').trim() || null,
        baseTree: null,
        releaseId: null,
        builtAt: null,
        pins: {}
      };
    } else {
      installedProblem = 'INSTALLED_BASE_UNKNOWN';
    }
  }
}

// --- 2. Base comparison ---------------------------------------------------------------
let baseStatus = 'UNVERIFIED';
let baseDetail = null;
if (!installed) {
  baseStatus = 'UNKNOWN';
  baseDetail = installedProblem;
} else if (!installed.baseSha) {
  baseStatus = 'UNKNOWN';
  baseDetail = 'INSTALLED_MANIFEST_WITHOUT_SHA';
} else if (expectBase) {
  const matches =
    installed.baseSha === expectBase ||
    (expectBase.length >= 8 && installed.baseSha.startsWith(expectBase)) ||
    (installed.baseSha.length >= 8 && expectBase.startsWith(installed.baseSha));
  baseStatus = matches ? 'MATCH' : 'MISMATCH';
  baseDetail = matches ? null : 'expected ' + expectBase + ', installed ' + installed.baseSha;
} else {
  baseStatus = 'OBSERVED';
}

// --- 3. Preserved production surface ---------------------------------------------------
const inventory = (root) => {
  const out = new Map();
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        out.set(relative(root, absolute).split('\\').join('/'), statSync(absolute).size);
      }
    }
  };
  if (existsSync(root)) walk(root);
  return out;
};

const prefixes = Array.isArray(scope.preservedRuntimePrefixes) ? scope.preservedRuntimePrefixes : [];
const removed = new Set(Array.isArray(scope.removedRuntimeFiles) ? scope.removedRuntimeFiles : []);
const packageDist = join(packageDir, 'dist');
const packageFiles = inventory(packageDist);
const missing = [];
let checked = 0;
let installedDist = null;
if (installed && installed.releaseDir) {
  installedDist = join(installed.releaseDir, 'dist');
  if (existsSync(installedDist)) {
    const installedFiles = inventory(installedDist);
    for (const [path, size] of installedFiles) {
      if (size === 0) continue;
      if (!prefixes.some((prefix) => path.startsWith(prefix))) continue;
      checked += 1;
      if (removed.has(path)) continue;
      if (!packageFiles.has(path) || packageFiles.get(path) === 0) missing.push(path);
    }
  }
}
const preservation = {
  scopePrefixes: prefixes.length,
  checkedFiles: checked,
  missing: missing.slice(0, 50),
  missingCount: missing.length,
  status: installedDist ? (missing.length === 0 ? 'PASS' : 'FAIL') : 'NOT_APPLICABLE'
};
const clientSdk = Array.isArray(scope.preservedClientSdk) ? scope.preservedClientSdk : [];
const clientSdkMissing = clientSdk.filter((name) => {
  const candidates = [join(packageDist, name), join(packageDist, 'client-sdk', name)];
  return !candidates.some((path) => existsSync(path) && statSync(path).size > 0);
});
if (clientSdkMissing.length) {
  preservation.status = 'FAIL';
  preservation.missingClientSdk = clientSdkMissing;
}

// --- Report ---------------------------------------------------------------------------
const blocking = [];
if (baseStatus === 'MISMATCH') blocking.push('INSTALLED_BASE_MISMATCH');
if (baseStatus === 'UNKNOWN' && !allowUnknownBase) blocking.push('INSTALLED_BASE_UNVERIFIED');
if (baseStatus === 'UNVERIFIED' && !allowUnknownBase) blocking.push('INSTALLED_BASE_UNVERIFIED');
if (preservation.status === 'FAIL') blocking.push('PRESERVED_SURFACE_MISSING');

const report = {
  ok: blocking.length === 0,
  blocking,
  candidate: { sha: packageManifest.candidate.sha, tree: packageManifest.candidate.tree ?? null },
  installed,
  installedProblem,
  base: { expected: expectBase ?? null, status: baseStatus, detail: baseDetail },
  preservation,
  releaseScope: {
    modules: (scope.modules ?? []).map((item) => item.name),
    routes: scope.routes ?? [],
    permissions: scope.permissions ?? [],
    collections: (scope.collections ?? []).map((item) => item.name),
    indexes: (scope.indexes ?? []).map((item) => item.collection + '.' + item.name),
    flags: scope.flags ?? {}
  }
};

if (json || true) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
if (blocking.includes('INSTALLED_BASE_MISMATCH')) process.exit(4);
if (blocking.includes('PRESERVED_SURFACE_MISSING')) process.exit(5);
if (blocking.includes('INSTALLED_BASE_UNVERIFIED')) process.exit(3);
process.exit(0);
