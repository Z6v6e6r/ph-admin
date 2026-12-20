# Standalone Viva Residency autoactivation

The release is a CUP-only delta against the current installed CUP #205 (`d09c7a595731e0346c3107aebe98901055788f3c`). The independently built #203 composition (`6d2ec91`) remains the exact historical successor of `e26f044bbdf19fc7c0009a15333ee76055e4b63c`. Choose the package that matches the serving commit and installed distribution hashes. It uses the existing Viva reader and the CUP observation owner. Keep the existing checkout, LK1 bundles and Node-RED graph pinned for qualification. Capture their actual versions at the start of the window. Keep the independent `SUBSCRIPTIONS_RESIDENCY_7291_PUBLIC_CONTROL_FILE` and its tenant-wide `open-all-resident-day` manifest in place. Record its hash, active tenant, public quote for type 839 / direction 7291, the included visit and the later 50% amount. Keep worker, launcher and Node-RED pins. If the installed CUP identity has moved, stop and qualify the new floor before installing.

## Admission

Keep the configured `SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE` set to `stop` at installation. The existing public-payment worker must be in `activate` mode with Residency sync and booking context enabled. The worker must have verified tenant-wide Viva read access. Verify the exact SKU, 790 RUB payment, the sale-period policy and its digest, the tenant mapping and fence, observation indexes, and the absence of an instance projection or Projector checkpoint.

The operator may atomically replace `stop` with a version 1 `autoactivate-paid` manifest. The file must have owner root and mode 0600. The containing directories must be under root control and inaccessible for modification by other users. Verify the file through the active writer before proceeding.

| Key | Required value |
| --- | --- |
| `version` | `1` |
| `mode` | `autoactivate-paid` |
| `tenantId` | The trusted configured CUP tenant |
| `scope` | A canary order fingerprint, or `tenant` after separate commercial approval |
| `policyDigest` | The approved published Residency policy digest |
| `issuedAt`, `expiresAt` | Canonical UTC timestamps with milliseconds. The window is at most 15 minutes for one canary order and 24 hours for tenant scope |
| `paidFrom` | The lower bound on the verified Viva payment instant. The canary requires the value of `issuedAt`. Commercial renewals reuse the exact original approved paid cutoff |

Derive the canary fingerprint with `residencyAutoactivationOrderFingerprint` using the exact tenant, Viva holder and transaction ID independently read back before funding. Use the existing `reconcile-paid` manifest for separately granted recovery of known historical tuples.

### Continuous paid activation

Version 2 of `autoactivate-paid` requires tenant scope and an explicit JSON null in `expiresAt`.
The original tenant, policy digest, issue time and payment cutoff remain bound. The operator must
select this version through the [server handoff](../deploy/server-147/residency/README.md).
Time-limited v1 grants keep their existing deadlines. A missing expiry never enables continuous
activation. Canary orders and separate recovery grants retain their time limits. The worker
continues to check the grant before issuing a right and again in the write transaction.
Every purchase retains its own original 30-day term.

The public-payment worker requires a fresh Viva transaction for the exact 790 RUB Residency purchase. Card settlement requires a recognized sale channel (`SMS` or `WIDGET`), one full `CARD_ONLINE` leg, confirmed acquiring and zero or absent deposit. Deposit settlement requires `NO_PAYMENT`, zero remaining balance, zero discount and a single 79,000-kopeck `DEPOSIT` leg matching the transaction's deposit debit. Mixed funding, free promotions and contradictory evidence stay outside automatic issuance.

The repository checks the worker's funding proof and admission before the first write in each transaction attempt. The standard deposit path requires a scoped `autoactivate-paid` manifest and an eligible purchase at or after its `paidFrom`. Ordinary refresh and legacy HTTP cannot create a new deposit right. Buyer and Resident Day readback use the existing observation after the worker issues it. The original Viva term and the paid-sale publication are authoritative. Majority readback must confirm one matching observation.

For separately approved purchases before the commercial cutoff, the operator can publish a sibling file with the suffix `.historical-paid`. Keep the primary tenant `autoactivate-paid` file in use. The sibling file must be root-owned with mode 0600. It has exactly eight keys: `version` (1), `mode` (`historical-paid`), `tenantId`, `policyDigest`, `paidFrom`, `issuedAt`, `expiresAt`, and `purchases`. Copy the tenant, policy digest and original cutoff from the current commercial grant. Use canonical UTC timestamps and a window up to 15 minutes. List one to seven distinct recovery fingerprints derived from the exact tenant, buyer, transaction and issued instance.

The public worker revalidates the original payment, complete funding, holder, instance and term before writing. The primary commercial grant must still be valid for the same tenant, policy and cutoff. Its STOP revokes historical recovery too. After majority readback of exactly the approved observations, remove the sibling file. Verify the original cutoff, existing rights and the next completed worker cycle.

## A04 and A06

A04 evidence consists of the exact 790 RUB payment, unique issued Viva instance, CUP observation and readback of its original active term and policy. Capture the normal owner-authenticated readback if it is enabled. On an installation with the HTTP readback flag disabled, record the installed resolver result and record HTTP coverage as pending. The separate buyer-readback flag protects the owner-bound read route. Enabling the generic worker HTTP flag also enables its write entry point and is unnecessary for the in-process worker.

For A06 use an owner-approved, already authorized production LK1 session with a verified paid right. Before interacting with quotes, check the exact 790 RUB observation and holder. Use ordinary game 60-minute and ordinary group-training quotes with active price targets. Capture base price, quoted price, GAME −30%, GROUP −50%, selected right, policy digest, freshness and unchanged booking, charge and visit counters. Stop before the booking or checkout action.

## A07 first real purchase

1. Obtain independent acceptance of the immutable CUP package and a separate owner decision for installation in STOP. At installation, verify the Linux artifact hash, one serving process, selected runtime identity, health, the same database and policy binding, both control files, Node-RED graph, launcher and two completed scans on the expected Viva catalogue. Start with a snapshot of exact PAID and legacy rights and current pending cases.
2. Obtain a separate owner decision for a tenant-scoped `autoactivate-paid` window. Record the tenant, approved policy digest, fixed UTC payment cutoff, UTC expiry, staffed observation window, STOP operator and alert recipient. Verify alert delivery and the atomic STOP procedure before the switch. Retain the same `paidFrom` if the window is renewed. Keep public checkout channels within their independently approved scope.
3. Observe the first real buyer payment for each admitted funding method in Viva using the exact settlement criteria above. Within the agreed SLA, capture one unique issued Viva instance and one matching background-created CUP observation before a buyer refresh, with the original 30-day term and approved policy. Establish worker causality using cycle events and majority readback. A provider `NEW` instance can be eligible when the verified facts establish its term.
4. Confirm the same observation after the next completed scan. Compare the prior paid and legacy rights, policy and unrelated routes. Capture authorized read-only GAME30 and GROUP50 quotes on the right, and send the scoped result to Hermes. If the window ends before qualifying evidence exists, restore STOP and leave A07 pending.

## Monitoring and return to STOP

Monitor the admission file's digest, scope and expiration independently of the worker. Alert on unexpected gate contents or loss, expiry risk, host/runtime drift, missing completed-cycle heartbeat, new missing rights beyond the agreed grace period, `noIssuedInstance`, `unverified`, competing windows and any unexpected change outside the authorized cohort. Use the known tail as baseline and compare exact cohort deltas. Page the STOP operator for degraded scans beyond the agreed SLA. Worker aggregate counts alone do not prove exact cardinality or isolate the approved cohort.

On unexpected pricing, identity, status, amount, binding, publication, duplicates, timeout, refund, competing writer activity or scope drift, atomically restore `stop` and verify the active process reads it. Let already-admitted Mongo transactions finish or time out, then reconcile the exact original operation by majority readback and fresh Viva evidence. Preserve valid observations, the original transaction and its original payment link. An uncertain payment or commit requires readback before any retry. The ordinary LK1 and other CUP routes retain their own gates. Reverting the CUP artifact is a separate authorized operation after STOP and target compatibility checks.

The inverse archive restores the exact #205 files. Apply that binary inverse only while no deposit-funded right has been issued. After deposit issuance, restore STOP with the deposit-compatible reader in place. The #205 reader rejects Viva's deposit settlement tuple on refresh even when the observation is still in MongoDB.
