// CL-00. Read committed code, never the worktree, runtime config, databases or provider data.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sources = [
  ['ph-admin', 'bc9dd8757e2ba39884200f87b65322bc5195a8f1', fileURLToPath(new URL('../', import.meta.url)),
    ['src', 'client-sdk']],
  ['lk', '9a04b23f011bd0c38f278987aa16d789fa0feff4', process.argv[2],
    ['src', 'scripts', 'android/app/src/main/java', 'ios/App/App']],
  ['lk2', 'cf42c4775c7bc9b48ceda6d26b60fc5f9e9dd349', process.argv[3],
    ['apps', 'packages']]
];
if (process.argv.length !== 4) {
  throw new Error('Usage: node scripts/customer-source-inventory.mjs <lk checkout> <lk2 checkout>');
}

// Lexical leads only. A token can occur in a type, a comment or a disabled path.
// Return paths and line numbers, never matched text or values.
const signals = {
  vivaEndUser: '/end-user/api/',
  vivaClientTransport: 'VIVA_END_USER_API_URL|[Vv]ivaClientTransport|[Cc]lientAssisted|viva-client-adapter',
  vivaAdminCandidate: 'VivaAdmin|VivaClientAdmin|/api/v[12]/(clients|contracts|transactions)',
  identity: 'userId|clientId|playerKey|actorId|external_identities',
  read: '@Get\\(|[.](get|findOne|findMany|aggregate)\\(|["\']GET["\']',
  write: '@(Post|Patch|Put|Delete)\\(|[.](post|put|patch|delete|insertOne|updateOne|deleteOne|replaceOne)\\(|["\'](POST|PUT|PATCH|DELETE)["\']',
  event: 'trackAnalyticsEvent|trackClientError|client_error|[Oo]utbox|[Ee]ventId',
  trace: 'correlationId|requestId|operationId|idempotencyKey',
  fallback: '[Ff]allback|[Rr]econcile|[Rr]etry|[Ss]tale'
};
const combined = Object.values(signals).join('|');
const matchers = Object.entries(signals).map(([key, pattern]) => [key, new RegExp('^(?:' + pattern + ')$')]);
const report = [];
for (const [repo, revision, cwd, roots] of sources) {
  const git = (...args) => execFileSync('git', ['--no-pager', '-c', 'core.quotePath=false', '--literal-pathspecs', ...args], {
    cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }
  });
  const files = new Map();
  for (const path of git('ls-tree', '-r', '-z', '--name-only', revision, '--',
    ...roots).split('\0')) {
    if (!/\.(?:[cm]?[jt]sx?|java|kt|swift)$/.test(path) ||
        /(?:^|\/)(?:__tests__|fixtures|testing|tests?|__mocks__|secrets)\/|\.(?:test|spec|d)\.[^.]+$/.test(path)) continue;
    if (path.startsWith('scripts/') && !/^scripts\/nodered_[^/]+_nodes\/[^/]+\.js$/.test(path)) continue;
    if (repo === 'lk2' && !/^(?:apps|packages)\/[^/]+\/src\//.test(path)) continue;
    files.set(path, { path, lines: {} });
  }
  if (!files.size) throw new Error('Empty tree for ' + repo);
  // Limit each command to the selected source files and stay below argv limits.
  const paths = [...files.keys()];
  for (let i = 0; i < paths.length; i += 150) {
    let output;
    try {
      output = git('grep', '--no-color', '-I', '-n', '-o', '-E', '-e', combined, revision, '--', ...paths.slice(i, i + 150));
    } catch (error) {
      if (error.status === 1) continue; // git grep: no matches
      throw error;
    }
    for (const row of output.trimEnd().split('\n')) {
      const match = row.slice(revision.length + 1).match(/^(.+?):(\d+):(.+)$/);
      if (!match || !files.has(match[1])) throw new Error('Unexpected git grep path in ' + repo);
      const [, path, line, token] = match;
      for (const [key, regex] of matchers) {
        if (!regex.test(token)) continue;
        const refs = (files.get(path).lines[key] ??= []);
        if (refs.at(-1) !== Number(line)) refs.push(Number(line));
      }
    }
  }
  const rows = [...files.values()];
  const counts = Object.fromEntries(Object.keys(signals).map(key =>
    [key, rows.filter(file => file.lines[key]).length]));
  report.push({ repo, revision, fileCount: rows.length, counts, files: rows });
}
console.log(JSON.stringify(report, null, 2));
