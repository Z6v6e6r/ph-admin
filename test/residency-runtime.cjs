// Exercise the compiled runtime in the Linux artifact, without credentials or network access.
const assert = require('node:assert/strict');
const path = require('node:path');
const fpr = require(path.resolve(process.argv[2], 'dist/tournaments/residency-fpr-v5.js'));
const scope = [['fixture', 'studio', 'organization']];
const effective = '2026-01-01T00:00:00.000Z';
const now = Date.parse(effective);
const event = { tenantKey: 'fixture', studioId: 'studio', exerciseId: 'exercise' };
const digest = 'sha256:45b229fb64e992ac116a8c06b625b274ea54998dc81412ade696fc23edc51c54';
assert.equal(fpr.FPR_V5_COMPATIBILITY_DIGEST, digest);
const policy = fpr.fprDigest([digest, effective, 'VIVA_STUDIO_ORGANIZATIONS_V1', scope, [839, 1013],
  'VIVA_MAPPED_CATALOG_V1']);
Object.assign(process.env, {
  SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED: 'true',
  SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT: effective,
  SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS: JSON.stringify(scope),
  SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS: '1013,839',
  SUBSCRIPTIONS_RESIDENCY_FPR_V5_MAPPED_CATALOG_ENABLED: 'true',
  SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST: policy
});
assert.equal(fpr.fprV5Publication(digest, event, now).organizationId, 'organization');
assert.throws(() => fpr.fprV5Publication(digest, { ...event, studioId: 'other' }, now));
assert.equal(fpr.fprV5Price(550000), 275000);
assert.equal(fpr.fprV5Price(550000, 240000), 240000);
assert.throws(() => fpr.fprV5Price(0));
