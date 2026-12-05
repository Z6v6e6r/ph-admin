import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const root = process.env.SUPPORT_MEDIA_RECOVERY_ROOT;
assert(root && path.isAbsolute(root), 'Set an owned built recovery tree');
const require = createRequire(path.join(root, 'package.json'));
const { SupportMediaService } = require('./dist/support/support-media.service.js');
const sharp = require('sharp');
const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#123abc' } }).jpeg().toBuffer();
let objects = 0, signs = 0;
const keys = new Set();
const store = { put: async key => {
  assert(!keys.has(key), 'Recovery must not reuse keys when the provider ignores conditional writes');
  keys.add(key); objects++; return 'synthetic-immutable-version';
},
  deliveryUrl: async (key, version) => { assert(keys.has(key)); assert.equal(version, 'synthetic-immutable-version'); signs++; return `https://synthetic.invalid/image.jpg?renewed=${signs}`; } };
const options = { enabled: true, secret: 'synthetic-recovery-secret-over-thirty-two-bytes', store };
const before = new SupportMediaService(options);
const attachments = await before.prepare([{ id: 'synthetic-photo', type: 'IMAGE', url: 'data:image/jpeg;base64,' + bytes.toString('base64') }], 'synthetic-client-and-dialog');
const record = JSON.stringify({ message: { id: 'synthetic-message', attachments }, outbox: { id: 'synthetic-command', attachments } });
const afterRestart = new SupportMediaService(options);
const read = await afterRestart.present(JSON.parse(record));
assert(read.message.attachments[0].url.startsWith('https://'));
assert(read.outbox.attachments[0].url.startsWith('https://'));
assert.equal(objects, 1, 'Recovery reads cannot upload or dispatch anything');
assert.equal(signs, 2); assert(!JSON.stringify(read).includes('cup-media:v1:'));
const input = { type: 'IMAGE', url: 'data:image/jpeg;base64,' + bytes.toString('base64') };
await afterRestart.prepare([{ ...input, id: 'repeat-one' }, { ...input, id: 'repeat-two' }], 'synthetic-client-and-dialog');
await new SupportMediaService(options).prepare([{ ...input, id: 'repeat-after-restart' }], 'synthetic-client-and-dialog');
assert.equal(keys.size, 4, 'Each identical upload has its own current object, including after restart');
await afterRestart.present(JSON.parse(record));
assert.equal(objects, 4, 'Reading the original history after repeated uploads creates no new object');
const { MEDIA_RECOVERY_SOURCES, resolveC06MediaRecovery, verifyMediaRecoverySources } = await import('../scripts/lib/cup-media-recovery-closure.mjs');
const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const c06 = resolveC06MediaRecovery(source);
if (c06) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), c06.runtimeCommit, 'Unexpected C06 recovery source');
  assert.equal(git('rev-parse', 'HEAD^{tree}'), c06.runtimeTree, 'Unexpected C06 recovery tree');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'C06 recovery source is dirty');
} else {
  verifyMediaRecoverySources(source, root, MEDIA_RECOVERY_SOURCES);
}
console.log('compiled media-aware recovery: photo refs survive restart and renew for history/outbox, zero provider calls PASS');
