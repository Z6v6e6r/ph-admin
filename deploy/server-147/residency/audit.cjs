const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const app = createRequire(process.cwd() + '/package.json');
app('reflect-metadata');
app('@nestjs/common').Logger.overrideLogger(false);
const { MongoClient } = app('mongodb');
const { VivaAdminService } = app('./dist/integrations/viva/viva-admin.service.js');
const { SubscriptionsRepository } = app('./dist/subscriptions/subscriptions.repository.js');
const { SubscriptionRuntimeContextService } = app('./dist/subscriptions/subscription-runtime-context.service.js');
const { ResidencyProviderSyncService } = app('./dist/subscriptions/residency-provider-sync.service.js');
const { ResidencyObservationRepository } = app('./dist/subscriptions/residency-observation.repository.js');

const providerFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(String(input));
  const verb = init?.method ?? 'GET';
  const read = verb === 'GET' && url.origin === 'https://api.vivacrm.ru' && url.pathname.startsWith('/api/v1/');
  const authenticate = verb === 'POST' && url.origin === 'https://kc.vivacrm.ru'
    && url.pathname === '/realms/prod/protocol/openid-connect/token';
  if (!read && !authenticate) throw new Error('NETWORK_SCOPE');
  return providerFetch(input, { ...init, redirect: 'error' });
};
// Supplied over stdin by the pinned renewer after checking the admission and release.
const approvedRefs = new Set(scope.approvedRefs);
const describe = error => /^[A-Z0-9_]{3,48}$/.test(error?.message ?? '') ? error.message
  : error?.getResponse?.()?.code ?? error?.codeName ?? error?.name ?? 'ERROR';
const ref = value => createHash('sha256').update(value).digest('hex').slice(0, 20);

(async () => {
  const start = new Date();
  const control = fs.readFileSync(process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE,'utf8');
  // Offline authority for read-only inspection comes from the pinned seed, never a temporary live grant.
  if (scope.stoppedSeed && control.trim() !== 'stop') throw Error('NOT_STOPPED');
  const gate = scope.stoppedSeed || JSON.parse(control);
  const manifestBytes = fs.readFileSync('runtime-manifest.json');
  const expectedRelease = JSON.parse(manifestBytes).sourceCommit;
  const tenantId = process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID;
  if (expectedRelease !== scope.source || process.cwd() !== '/opt/ph-admin-releases/ph-admin-backend-' + scope.source
    || createHash('sha256').update(manifestBytes).digest('hex') !== scope.manifest || gate.mode !== 'autoactivate-paid'
    || gate.tenantId !== tenantId || gate.paidFrom !== scope.paidFrom) throw Error('BASELINE_SCOPE');
  if (scope.acceptance) {
    if (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_MAPPED_CATALOG_ENABLED !== 'true') throw Error('FPR_SCOPE');
    // Check the installed LK contract and each effective mapping before any external read.
    const fpr = app('./dist/tournaments/residency-fpr-v5.js');
    const digest = 'sha256:45b229fb64e992ac116a8c06b625b274ea54998dc81412ade696fc23edc51c54';
    const mappings = JSON.parse(process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS);
    if (!Array.isArray(mappings) || mappings.length !== 20 || fpr.FPR_V5_COMPATIBILITY_DIGEST !== digest
      || fpr.fprV5Price(550000) !== 275000 || fpr.fprV5Price(550000, 240000) !== 240000) throw Error('FPR_SCOPE');
    for (const [tenantKey, studioId, organization] of mappings) {
      const event = { tenantKey, studioId, exerciseId: 'publication-check' };
      const publication = fpr.fprV5Publication(digest, event, start.getTime());
      if (publication.organizationId !== organization || publication.categoryIds.join(',') !== '839,1013') {
        throw Error('FPR_SCOPE');
      }
    }
  }
  const expectedStudios = Number(process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS);
  const studioId = process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID;
  if (!Number.isSafeInteger(expectedStudios) || expectedStudios !== 28 || !studioId) throw Error('SCAN_SCOPE');
  const uri = process.env.SUBSCRIPTIONS_MONGODB_URI || process.env.MONGODB_URI;
  const mongo = new MongoClient(uri,{serverSelectionTimeoutMS:5000,readPreference:'primary',readConcern:{level:'majority'},maxPoolSize:4});
  const repo = new ResidencyObservationRepository();
  const runtimeRepo = new SubscriptionsRepository();
  try {
    await mongo.connect();
    const viva = new VivaAdminService();
    viva.db = mongo.db(viva.dbName);
    const db = mongo.db(process.env.SUBSCRIPTIONS_MONGODB_DB);
    const authority = await repo.binding(tenantId);
    const identity = new SubscriptionRuntimeContextService(undefined,runtimeRepo);
    const owner = new ResidencyProviderSyncService(identity,repo,viva);
    if (!authority.publications.some(p=>p.policyDigest===gate.policyDigest)) throw Error('POLICY_NOT_OBSERVED');
    // Only the read-only continuous audit gets a longer budget. No extra reads or consumers.
    const continuous = gate.version === 2 && !scope.stoppedSeed;
    const deadline = Date.now() + (continuous ? 235000 : 140000);
    const discovery = Math.min(deadline, Date.now() + (continuous ? 120000 : 65000));
    const references=await viva.scanResidencyTransactions(expectedStudios,studioId,discovery);
    if (Date.now() >= discovery) throw Error('AUDIT_DEADLINE');
    let cursor=0;
    const counts={references:references.length, confirmed:0, excluded:0, active:0, errors:0};
    const exact=[], verifiedRights=[], expired=[];
    async function consume() {
      while(cursor<references.length) {
        const input=references[cursor++];
        if(Date.now()>=deadline) throw Error('AUDIT_DEADLINE');
        try {
          const candidate=await viva.readResidencyPaymentCandidate(input,deadline);
          if(!candidate || candidate.reversed) { counts.excluded++; continue; }
          counts.confirmed++;
          const { clientSubscriptionId:id }=candidate;
          if(!id) throw Error('UNVERIFIED_RIGHT');
          if(!candidate.eligible) {
            if (!candidate.expiredDigest || !(candidate.paidAt >= Date.parse(gate.paidFrom))
                || approvedRefs.has(ref(input.transactionId))) throw Error('UNVERIFIED_RIGHT');
            const row = await owner.expiredPaymentEvidence({ providerClientId:input.clientId,
              providerTransactionId:input.transactionId, clientSubscriptionId:id },candidate,deadline,gate.policyDigest);
            expired.push(row);
            // Keep the paid interval in overlap detection. It is never counted as an active right.
            exact.push({ref:ref(input.transactionId),holder:ref(input.clientId),state:'EXPIRED',
              when:new Date(candidate.paidAt).toISOString(),until:row.until});
            continue;
          }
          const live=await owner.reconcilePublicPayment({providerClientId:input.clientId,
            providerTransactionId:input.transactionId,clientSubscriptionId:id},false);
          if(!live.active || live.activated) throw Error('UNVERIFIED_RIGHT');
          const fact={ref:ref(input.transactionId),holder:ref(input.clientId),state:'ACTIVE',
            when:new Date(candidate.paidAt).toISOString(),until:new Date(candidate.until).toISOString()};
          if(approvedRefs.has(fact.ref)) {
            const actor=identity.residencyBackgroundIdentity(input.clientId);
            const { facts }=await owner.readEvidence(actor,id,studioId,Math.min(deadline,Date.now()+8000),true,true);
            const { binding }=owner.bindPurchase(authority,facts);
            const rows=await db.collection('subscription_residency_provider_observations').find({tenantId,
              $or:[{clientSubscriptionId:id},{'facts.transactionId':input.transactionId}]},
              {projection:{_id:0,clientSubscriptionId:1,'facts.transactionId':1,'facts.activeFrom':1,'facts.activeTo':1},
                maxTimeMS:3500}).limit(2).toArray();
            if(facts.transactionId!==input.transactionId || !facts.eligible || facts.purchaseAmountMinor!==79000
              || facts.paymentStatus!=='PAID' || !['NEW','ACTIVE'].includes(facts.providerStatus)
              || binding.policyDigest!==gate.policyDigest || rows.length!==1 || rows[0].clientSubscriptionId!==id
              || rows[0].facts?.transactionId!==facts.transactionId || rows[0].facts?.activeFrom!==facts.activeFrom
              || rows[0].facts?.activeTo!==facts.activeTo) throw Error('APPROVED_RIGHT_CHANGED');
            verifiedRights.push({...fact,right:ref(id),from:facts.activeFrom,to:facts.activeTo,amountMinor:79000});
          }
          counts.active++;
          exact.push(fact);
        } catch { counts.errors++; }
      }
    }
    await Promise.all([consume(),consume(),consume()]);
    const byHolder=new Map();
    for(const entry of exact) {
      const current=byHolder.get(entry.holder)??[];
      current.push(entry); byHolder.set(entry.holder,current);
    }
    const overlapping=[];
    for(const entries of byHolder.values()) {
      entries.sort((a,b)=>a.when.localeCompare(b.when));
      const overlaps=entries.flatMap((x,i)=>entries.slice(0,i).filter(previous=>previous.until>x.when).map(previous=>[previous,x]));
      overlapping.push(...overlaps);
    }
    // The final in-flight read can finish after the cursor reaches the end.
    if (Date.now() >= deadline) throw Error('AUDIT_DEADLINE');
    console.log(JSON.stringify({version:1,source:expectedRelease,startedAt:start.toISOString(),completedAt:new Date().toISOString(),
      paidFrom:gate.paidFrom,oldExpiry:gate.expiresAt,expectedStudios,counts,expired,overlapping,verifiedRights:verifiedRights.sort((a,b)=>a.ref.localeCompare(b.ref)),
      exactSetSha256:createHash('sha256').update(JSON.stringify(exact.sort((a,b)=>a.ref.localeCompare(b.ref)))).digest('hex')}));
  } finally {await Promise.all([repo.onModuleDestroy(),runtimeRepo.close(),mongo.close()]);}
})().catch(error=>{console.error(JSON.stringify({state:'FAILED',code:describe(error)}));process.exitCode=1;});
