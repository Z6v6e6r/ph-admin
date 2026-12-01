import { createHash } from 'node:crypto';
import { MongoClient } from 'mongodb';

const key = 'SUBSCRIPTIONS_RESIDENCY_FPR_BOOKING_ENABLED';
const [action, pin, revisionText, ...extra] = process.argv.slice(2);
const uri = process.env.TOURNAMENTS_MONGODB_URI || process.env.MONGODB_URI;
const database = process.env.TOURNAMENTS_MONGODB_DB || process.env.MONGODB_DB;
if (!uri || !database || extra.length || !['read', 'on', 'off'].includes(action)) {
  console.error('Usage: node residency-fpr-booking-gate.mjs read | on|off TARGET_SHA256 EXPECTED_REVISION');
  process.exit(2);
}
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
try {
  await client.connect();
  const hello = await client.db('admin').command({ hello: 1 });
  if (!hello.isWritablePrimary || !hello.setName || !Array.isArray(hello.hosts)) throw new Error('Gate requires a writable replica set.');
  const target = createHash('sha256').update(JSON.stringify([database, hello.setName, [...hello.hosts].sort()])).digest('hex');
  const controls = client.db(database).collection('tournament_booking_controls');
  const query = { _id: key };
  const read = () => controls.findOne(query, { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 3000 });
  const row = await read();
  if (row && (!Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.enabled !== 'boolean')) {
    throw new Error('Invalid persisted gate state.');
  }
  const lastRevision = row?.revision ?? 0;
  const wanted = action === 'on';
  if (action === 'read') {
    console.log(JSON.stringify({ target, enabled: row?.enabled ?? false, revision: lastRevision }));
  } else {
    if (pin !== target || !/^(0|[1-9][0-9]*)$/.test(revisionText ?? '') || Number(revisionText) !== lastRevision) {
      throw new Error('Target or expected revision mismatch.');
    }
    const changed = (row?.enabled ?? false) !== wanted;
    const final = changed ? await controls.findOneAndUpdate(
      { ...query, revision: row ? lastRevision : { $exists: false } },
      { $set: { enabled: wanted }, $inc: { revision: 1 } },
      { upsert: !row, returnDocument: 'after', maxTimeMS: 5000, writeConcern: { w: 'majority', j: true, wtimeoutMS: 5000 } }
    ) : row;
    if (changed && (!final || final.enabled !== wanted || final.revision !== lastRevision + 1)) {
      throw new Error('Gate write outcome needs readback. Avoid repeating an unresolved write.');
    }
    console.log(JSON.stringify({ target, enabled: wanted, revision: changed ? final.revision : lastRevision, changed }));
  }
} catch (error) {
  // Avoid returning driver messages with connection material or document contents.
  console.error(['Gate operation blocked', error.codeName ?? error.name].join(' '));
  process.exitCode = 1;
} finally {
  await client.close();
}
