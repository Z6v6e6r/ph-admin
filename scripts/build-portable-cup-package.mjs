#!/usr/bin/env node
/**
 * LEVEL-07 portable ЦУП package builder.
 *
 * The earlier candidate was only installable on a machine that already had a dependency
 * tree at `../ph-admin-184/node_modules`, because a symlink to it was committed. This
 * builder produces a package that carries its own production dependency tree:
 *
 *   npm ci (locked) -> npm run build -> npm ci --omit=dev inside the package
 *
 * Layout of the produced package (extracted from the tarball):
 *
 *   MANIFEST.json      candidate SHA, build environment, pins, digest summary
 *   SHA256SUMS         digest of every packaged file
 *   install.sh         atomic release install with previous-release rollback
 *   rollback.sh        return to the previous (or a named) release
 *   dist/              compiled NestJS runtime plus served client-sdk assets
 *   package.json       runtime manifest
 *   package-lock.json  exact dependency lock used for the packaged node_modules
 *   node_modules/      production dependencies only, no external link
 *   deploy/            operator assets shipped with the release
 *
 * Usage:
 *   node scripts/build-portable-cup-package.mjs --out dist-release \
 *     [--sha <git sha>] [--cache <npm cache dir>] [--pin name=sha]... \
 *     [--skip-install] [--skip-build] [--keep-stage]
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const rootDir = resolve(process.cwd());
const args = process.argv.slice(2);

function readFlag(name, fallback = null) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const outDir = resolve(readFlag('--out') ?? '');
if (!readFlag('--out')) {
  console.error('missing required --out <dir>');
  process.exit(2);
}
const skipInstall = args.includes('--skip-install');
const skipBuild = args.includes('--skip-build');
const keepStage = args.includes('--keep-stage');
const npmCache = readFlag('--cache');
const pins = {};
for (let index = 0; index < args.length; index += 1) {
  if (args[index] !== '--pin') continue;
  const raw = args[index + 1] ?? '';
  const split = raw.indexOf('=');
  if (split < 1) {
    console.error(`invalid --pin ${raw}; expected name=sha`);
    process.exit(2);
  }
  pins[raw.slice(0, split)] = raw.slice(split + 1);
}

const run = (command, commandArgs, options = {}) => {
  return execFileSync(command, commandArgs, {
    cwd: options.cwd ?? rootDir,
    encoding: 'utf8',
    stdio: options.capture === false ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) }
  });
};

const step = (message) => process.stderr.write(`[portable] ${message}\n`);
const sha256File = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

// --- Preconditions -------------------------------------------------------------------
const headSha = run('git', ['rev-parse', 'HEAD']).trim();
// --sha accepts any revision git can resolve (HEAD, a branch, or an abbreviation).
let requestedSha;
try {
  requestedSha = run('git', ['rev-parse', '--verify', `${readFlag('--sha', headSha)}^{commit}`]).trim();
} catch {
  console.error(`--sha ${readFlag('--sha', headSha)} is not a commit in this repository`);
  process.exit(3);
}
if (headSha !== requestedSha) {
  console.error(`HEAD ${headSha} does not match the expected candidate ${requestedSha}`);
  process.exit(3);
}
const expectedSha = headSha;
const dirty = run('git', ['status', '--porcelain']).trim();
if (dirty) {
  console.error(`refusing to package a dirty tree:\n${dirty}`);
  process.exit(3);
}
step(`candidate ${headSha}`);

// The installability gate must pass before anything is installed or built.
run('node', ['scripts/check-installable-tree.mjs'], { capture: false });

// --- Build from the locked dependency set --------------------------------------------
const npmCacheArgs = npmCache ? ['--cache', resolve(npmCache)] : [];
if (!skipInstall) {
  step('npm ci (locked)');
  run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', ...npmCacheArgs], { capture: false });
}
if (!skipBuild) {
  step('npm run build');
  run('npm', ['run', 'build'], { capture: false });
}

const distMain = join(rootDir, 'dist', 'main.js');
const distSdk = join(rootDir, 'dist', 'client-sdk', 'phab-training-restrictions-admin.js');
for (const required of [distMain, distSdk]) {
  if (!existsSync(required)) {
    console.error(`build output missing: ${relative(rootDir, required)}`);
    process.exit(4);
  }
}

// --- Stage the package ---------------------------------------------------------------
const buildDate = new Date();
// Minute precision keeps two builds of the same commit on the same day apart: a date-only
// name made the second tarball overwrite the first one on extraction.
const stamp = buildDate.toISOString().slice(0, 16).replace(/[-:T]/g, '');
const packageDirName = `ph-admin-${headSha.slice(0, 12)}-${stamp}`;
const stageRoot = join(outDir, '.stage');
const stageDir = join(stageRoot, packageDirName);
mkdirSync(stageDir, { recursive: true });

step(`staging ${packageDirName}`);
cpSync(join(rootDir, 'dist'), join(stageDir, 'dist'), { recursive: true });
cpSync(join(rootDir, 'package.json'), join(stageDir, 'package.json'));
cpSync(join(rootDir, 'package-lock.json'), join(stageDir, 'package-lock.json'));
for (const relativePath of ['deploy/server-147/env.147.example', 'deploy/server-147/README.md']) {
  const source = join(rootDir, relativePath);
  if (!existsSync(source)) continue;
  const destination = join(stageDir, relativePath);
  mkdirSync(join(destination, '..'), { recursive: true });
  cpSync(source, destination);
}

step('npm ci --omit=dev inside the package');
run(
  'npm',
  ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', ...npmCacheArgs],
  { cwd: stageDir, capture: false }
);

const portableDir = join(rootDir, 'deploy', 'portable');
for (const script of ['install.sh', 'rollback.sh']) {
  const source = join(portableDir, script);
  if (!existsSync(source)) {
    console.error(`missing operator script: deploy/portable/${script}`);
    process.exit(5);
  }
  cpSync(source, join(stageDir, script));
  execFileSync('chmod', ['755', join(stageDir, script)]);
}
// The preflight and its machine-readable release scope travel with the package so the
// operator can identify the installed base and prove surface preservation without a checkout.
for (const asset of ['preflight.mjs', 'release-scope.json']) {
  const source = join(portableDir, asset);
  if (!existsSync(source)) {
    console.error(`missing operator asset: deploy/portable/${asset}`);
    process.exit(5);
  }
  cpSync(source, join(stageDir, asset));
}
execFileSync('chmod', ['755', join(stageDir, 'preflight.mjs')]);
// Operator scripts that only need the packaged production dependencies: the accepted-catalog
// importer and the restriction index planner. They are shipped so neither the catalog import
// nor the index check needs a separate checkout on the target host.
mkdirSync(join(stageDir, 'scripts'), { recursive: true });
for (const script of [
  'training-type-catalog-import.mjs',
  'training-type-catalog-import-core.mjs',
  'training-restrictions-indexes.mjs',
  'game-restrictions-indexes.mjs'
]) {
  const source = join(rootDir, 'scripts', script);
  if (!existsSync(source)) {
    console.error(`missing operator script: scripts/${script}`);
    process.exit(5);
  }
  cpSync(source, join(stageDir, 'scripts', script));
}

// --- Package symlinks ----------------------------------------------------------------
// Every symlink inside the package must stay inside it. This is the artifact-level
// counterpart of the repository gate: a package that points at a neighbouring checkout is
// not portable even when the git index is clean.
const packageSymlinks = [];
const auditSymlinks = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name);
    const relativePath = relative(stageDir, absolute).split(sep).join('/');
    if (entry.isSymbolicLink()) {
      const target = readlinkSync(absolute);
      const resolved = resolve(dir, target);
      const inside = relative(stageDir, resolved);
      if (isAbsolute(target) || inside.startsWith('..') || isAbsolute(inside)) {
        console.error(`package symlink escapes the package: ${relativePath} -> ${target}`);
        process.exit(6);
      }
      if (!existsSync(resolved)) {
        console.error(`package symlink dangles: ${relativePath} -> ${target}`);
        process.exit(6);
      }
      packageSymlinks.push(`${relativePath} -> ${target}`);
      continue;
    }
    if (entry.isDirectory()) auditSymlinks(absolute);
  }
};
step('checking package symlinks');
auditSymlinks(stageDir);

// --- Digests -------------------------------------------------------------------------
function listFiles(dir, skip = new Set()) {
  const result = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name);
    const relativePath = relative(stageDir, absolute).split(sep).join('/');
    if (skip.has(relativePath)) continue;
    if (entry.isDirectory()) {
      result.push(...listFiles(absolute, skip));
    } else {
      result.push(relativePath);
    }
  }
  return result;
}

const lockfileSha = sha256File(join(stageDir, 'package-lock.json'));
const manifest = {
  schemaVersion: 1,
  kind: 'ph-admin-portable-release',
  project: 'level-restrictions',
  component: 'cup',
  package: {
    name: JSON.parse(readFileSync(join(stageDir, 'package.json'), 'utf8')).name,
    version: JSON.parse(readFileSync(join(stageDir, 'package.json'), 'utf8')).version,
    directory: packageDirName
  },
  candidate: {
    sha: headSha,
    tree: run('git', ['rev-parse', 'HEAD^{tree}']).trim(),
    ref: (() => {
      try {
        return run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
      } catch {
        return 'detached';
      }
    })(),
    parent: run('git', ['rev-parse', 'HEAD^']).trim()
  },
  build: {
    builtAt: buildDate.toISOString(),
    node: process.version,
    npm: (() => {
      try {
        return run('npm', ['--version']).trim();
      } catch {
        return 'unknown';
      }
    })(),
    platform: `${process.platform}/${process.arch}`,
    installation: 'npm ci --ignore-scripts (lockfile pinned), npm run build, npm ci --omit=dev in package',
    externalNodeModulesRequired: false
  },
  lockfile: {
    path: 'package-lock.json',
    sha256: lockfileSha,
    lockfileVersion: JSON.parse(readFileSync(join(stageDir, 'package-lock.json'), 'utf8')).lockfileVersion
  },
  pins,
  symlinks: {
    count: packageSymlinks.length,
    scope: 'all package symlinks resolve inside the package directory',
    entries: packageSymlinks.sort()
  },
  files: {
    count: 0,
    aggregateSha256: null,
    aggregateScope:
      'sha256 of the "<sha256>  <path>" lines in the path order they appear in SHA256SUMS, excluding SHA256SUMS and MANIFEST.json'
  }
};
writeFileSync(join(stageDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const files = listFiles(stageDir, new Set(['SHA256SUMS'])).sort();
const sums = [];
for (const relativePath of files) {
  sums.push(`${sha256File(join(stageDir, relativePath))}  ${relativePath}`);
}
if (sums.length !== files.length) {
  console.error('digest list does not match the packaged file list');
  process.exit(7);
}
manifest.files.count = sums.length;
// SHA256SUMS keeps the path-sorted order of `files`, so the aggregate covers exactly the
// lines a verifier sees after dropping the self-referential MANIFEST entry.
manifest.files.aggregateSha256 = createHash('sha256')
  .update(sums.filter((line) => !line.endsWith('  MANIFEST.json')).join('\n'))
  .digest('hex');
writeFileSync(join(stageDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`);
// MANIFEST.json is written last, so refresh its own line in place and keep the path order.
const manifestLine = `${sha256File(join(stageDir, 'MANIFEST.json'))}  MANIFEST.json`;
const manifestIndex = sums.findIndex((line) => line.endsWith('  MANIFEST.json'));
sums[manifestIndex] = manifestLine;
writeFileSync(join(stageDir, 'SHA256SUMS'), `${sums.join('\n')}\n`);

// --- Archive -------------------------------------------------------------------------
mkdirSync(outDir, { recursive: true });
const tarball = join(outDir, `${packageDirName}.tar.gz`);
rmSync(tarball, { force: true });
// COPYFILE_DISABLE stops macOS bsdtar from adding AppleDouble "._*" members.
run('tar', ['-czf', tarball, '-C', stageRoot, packageDirName], {
  capture: false,
  env: { COPYFILE_DISABLE: '1' }
});
const tarballSha = sha256File(tarball);
writeFileSync(`${tarball}.sha256`, `${tarballSha}  ${packageDirName}.tar.gz\n`);

// The archive must contain exactly the declared files plus SHA256SUMS, and directories only
// as structure: no AppleDouble, no .DS_Store, nothing outside the package directory.
const listing = run('tar', ['-tzf', tarball]).trim().split('\n').filter(Boolean);
const archiveDirs = listing.filter((entry) => entry.endsWith('/'));
const archiveFiles = listing.filter((entry) => !entry.endsWith('/'));
const expected = new Set([...files, 'SHA256SUMS'].map((relativePath) => `${packageDirName}/${relativePath}`));
const actual = new Set(archiveFiles);
const outside = listing.filter((entry) => !entry.startsWith(`${packageDirName}/`));
const appleDouble = listing.filter((entry) => /(^|\/)\._/.test(entry) || entry.includes('.DS_Store'));
const missing = [...expected].filter((entry) => !actual.has(entry));
const extra = [...actual].filter((entry) => !expected.has(entry));
if (outside.length || appleDouble.length || missing.length || extra.length) {
  console.error(
    `archive inventory mismatch: outside=${outside.length} appleDouble=${appleDouble.length} ` +
      `missing=${missing.length} extra=${extra.length}`
  );
  process.exit(8);
}
const archive = {
  entries: listing.length,
  directories: archiveDirs.length,
  files: archiveFiles.length,
  expectedFiles: expected.size,
  missing: 0,
  extra: 0,
  appleDouble: 0,
  outsidePackage: 0,
  inventoryMatched: true
};

const record = {
  schemaVersion: 1,
  candidate: headSha,
  packageDir: packageDirName,
  tarball: `${packageDirName}.tar.gz`,
  tarballSha256: tarballSha,
  tarballBytes: statSync(tarball).size,
  filesSha256: sha256File(join(stageDir, 'SHA256SUMS')),
  manifestSha256: sha256File(join(stageDir, 'MANIFEST.json')),
  builtAt: buildDate.toISOString(),
  archive,
  pins
};
writeFileSync(join(outDir, `${packageDirName}.manifest.json`), `${JSON.stringify(record, null, 2)}\n`);

if (!keepStage) rmSync(stageRoot, { recursive: true, force: true });

process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);