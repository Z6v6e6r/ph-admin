# C06 · Hermes independent review

ECP #13 owns this CUP delta. ECP #69 owns the 147 ingress and worker dependency. This candidate starts at B21 `bec3001c07f7fb450e7f0fb4c5ee0498ae85456c`. Keep the accepted LK #600 `baddf508f07b61accd3d45f3569439acc7fbe58e` and launcher selector `12782c83` evidence. Their installation admission is separate. [Prior Hermes finding](https://github.com/Z6v6e6r/engineering-control-plane/blob/main/events/receipts/7410665870.json) · [Operator dependency](https://github.com/Z6v6e6r/engineering-control-plane/blob/main/events/receipts/7431836023.json)

## Exact delta

- The existing integration token and a distinct configured relay credential authenticate the strict mode on `POST /support/dialogs/events`. The relay supplies the verified original issuer, original key, and raw wire digest. The CUP receipt stores the derived primary key and two hashes. Its normalized event digest detects changed effects and tolerates the relay's per-attempt timestamp. The original wire SHA remains the relay's authenticated assertion.
- The configured MAX authority persists the receipt, existing dialog, message in the appropriate collection, and any linked MAX queue command in one primary MongoDB transaction with majority journaled commit. A positive `STORED` ACK follows commit. `QUEUED` records queue acceptance. Delivery requires the separate worker ACK.
- Missing or ambiguous recipient/dialog and cross-client identities fail closed. Existing support onboarding establishes the binding. Retry reads the durable receipt and checks all linked records. A mismatched binding returns 409. Unknown commit, unavailable persistence, or a broken linkage returns 503. The same key is the only supported retry.
- `SUPPORT_C06_VIVA_DURABLE_ACK` defaults off. Original-protocol headers against the new CUP reader while off return 503. A relay using the old contract must cross a coordinated transition to carry the original key, issuer, raw SHA, and separate `x-viva-relay-token`. Link/OTP notifications make missed or incorrect route coverage an operational blocker.

## Review checklist

1. Inspect the controller trust boundary and fixture tests for missing/different credentials and missing original binding.
2. Use a disposable loopback Mongo replica set named `r3isolated` with test commands available. Run `node --require ts-node/register --test test/support-viva-durable-ack.mongodb.test.ts` with `R3_ISOLATED_MONGO` pointing to it. Verify the commit barrier, unacknowledged/missing storage, rollback on the later outbox failure, cache isolation, concurrent proof, same-key restart replay, mismatch, ordinary/system message routing, MAX lease and ACK, and unknown commit recovery.
3. Separately collect five operator records for the same verified issuer, original key, and raw POST /vivatest wire SHA. Require original attempt, retry attempt, committed ingress receipt with commit preceding ACK, terminal relay receipt, terminal CUP receipt and linked MAX outbox terminal readback when delivery is promised.
4. Before release, prove the exact configured MAX store supports multi-document transactions and retains the receipt collection and unique Mongo `_id` key. Verify each affected recipient shape, connector mode, delivery policy, primary/standby behavior, and whether actual TRAINING/PadelDay uses this ingress.
5. Qualify 147 T0/T1/T2 independently. Capture current process/graph and lease, cursor, pending inventory at T0. Verify controlled handoff and original-operation ownership at T1. At T2 verify one active worker and continuous cursor, pending and terminal readback tied to original keys.

## Forward and inverse

Provision the receipt collection in the confirmed MAX Mongo authority before enabling the strict contract. Retain the old configuration and read back installed source, Mongo settings, ingress route, and worker inventory. Acceptance requires a new exact relay/launcher/worker tuple and the authorized window. Preserve existing receipts, queues, and operations through rollback. Stop new strict ingress for the coordinated inverse and retain this reader while any strict caller or unresolved queue remains. A fallback to the old HTTP 201 path cannot attest a durable terminal result. No production changes are included here.
