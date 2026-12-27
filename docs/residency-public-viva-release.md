# Public Viva Residency activation

The existing Viva storefront remains the sales entry point for Residency at 790 ₽ for 30 days. The CUP worker checks Viva's admin transaction and owned-subscription reads and passes exact evidence to the existing observation owner. The current publication continues to determine the buyer's games and group-training benefits. Resident Day uses the installed CUP receipt path. FPR and JOIN settlement installation require separate acceptance.

## Admission and recovery

- Start from the installed CUP Resident Day source `5571eb5` and the reviewed activation owner in [CUP #168](https://github.com/Z6v6e6r/ph-admin/pull/168). Build the complete tree with the public worker change. Review the resulting service artifact against the live CUP baseline before switching.
- Validate the activity reads with authorized Viva admin access. The last complete census used 25 studios. Compare the worker's all-status list with the independently observed PAID/refund scopes before approving it. Confirm the provider response budget and check that a paid transaction with an older creation date is still visible.
- Each complete list scan includes transactions of all ages and statuses. An issued instance must have an explicit reference to that exact transaction in that client's complete subscription list. A purchase with zero or multiple matches waits for a later read or an operator check. The existing owner repeats the unique-match and financial reads before persisting. The original payment timestamp, amount, sale publication and 30-day interval drive the durable observation.
- Recover a lost acknowledgement by reading the exact stored observation, current provider facts and bound policy. A process restart begins a fresh scan. Exact successful replays use the existing Mongo transaction and fence. Subsequent paid transactions are evaluated independently. The processor pauses at its time budget and continues the same list on the next tick so older rows can progress. A provider reversal excludes the purchase on current evidence.
- Confirm the runtime tenant, provider admin scope, the existing booking and sync flags, catalog and observation indexes, healthy replica set and publication. Confirm both Projector flags are off, its product checkpoint is absent and the current fence has no Projector digest. The public worker refuses writes when Projector state is detected. The worker writes observations through CUP's existing owner. Viva's transaction and subscription endpoints are read-only in this path.
- Keep the existing CUP, LK1 frontend, public storefront, Node-RED graph and cancellation-worker identities pinned for the activation window. Check the effective Node-RED booking flag and the ordinary game and group quote before and after the approved switch. The CUP worker does not require a Node-RED import. For recovery, switch CUP back to the previous artifact or disable the public scan and restart CUP through the approved process. Preserve written observations and recheck exact existing rights.

### Recover confirmed payments while ordinary admission is stopped

The existing `SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE` accepts a
versioned recovery manifest as an alternative to `open` or `stop`. The
manifest is valid only for the public-payment worker in `activate` mode.
It admits new observations for one to seven exact paid purchases. Buyer
refresh and the other activation endpoints still see STOP for new rights.

The JSON must contain `version: 1`, `mode: "reconcile-paid"`,
`issuedAt`, `expiresAt`, and `purchases`. The control file must be owned
by root with mode `0600`. Times use UTC ISO format
with milliseconds, and the window may be at most 15 minutes. Each distinct entry
in `purchases` is the output of `residencyPaidRecoveryFingerprint` for
the runtime tenant, Viva product, client, transaction, and owned instance.
The product is fixed in the application. Keep the approved cohort and these
fingerprints in the restricted operating record.

1. Reconcile each approved row against fresh Viva readback and CUP before
   preparing the file. Verify the 790 ₽ payment, its unique owned subscription,
   absence of refund or cancellation, publication binding, and absence of an
   already issued right. Record the approved cohort and confirm projector STOP.
2. Verify the compatible CUP artifact and the configured STOP across the
   active writers. In the approved window, atomically replace the control
   with the restricted manifest. The same tuple is checked again inside each
   Mongo transaction attempt before the first write.
3. Use exact payment-to-right readback for every approved row and confirm
   the count and an out-of-scope paid control. Restore `stop` atomically
   after the cohort is reconciled or on an unexpected result. Allow admitted
   transactions to finish, then reconcile each uncertain commit against its
   original tuple before any retry. The private operating record should
   bind each before/after result to its fingerprint and the artifact digest.
4. Verify the ordinary LK group-training quote with the recovered right
   and a matching event. Capture the undiscounted price, 50% discount,
   final price, and zero visits consumed. A quote does not create a booking.

## Monitoring

See [scan recovery and commercial admission](residency-scan-recovery.md) for stalled reads, uncertain writes, STOP and reconciliation.

`SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE` defaults to off. Set `monitor` for a read-only rehearsal and `activate` only after the separate production approval. Set `SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS` to the attested count and `SUBSCRIPTIONS_RESIDENCY_PUBLIC_ALERT_GRACE_MINUTES` to the agreed operational SLA. The initial scan runs at startup. Monitor mode waits two minutes between runs.

Activation yields after roughly 90 seconds of work, resumes after five seconds and checks for newly paid transactions before continuing the queue. The single worker can insert up to 16 new orders across a scan. Additional orders wait for the next scan. A change in the holder of a transaction aborts the scan. A list omission, overflow or failed read invalidates completeness. In activation mode an incomplete slice with new errors waits 30 seconds before retrying. Healthy completed cycles wait 30 seconds. On the next full list only previously verified active transactions move to the back. A restart loses this in-memory ordering hint. All purchases go through the same provider checks and reconciliation.

Measure discovery latency, list traffic across all studios, provider rate limits, full scan intervals, and activation time on an authorized deployment. More frequent lists add provider reads. A healthy partial scan is never proof of a reconciled cohort.

Route the structured CUP event `residency_public_viva` through the designated monitoring pipeline. Its output contains aggregate counts. Alert on `paidWithoutRights > 0` or `competingClients > 0`, including when the state is incomplete. Two distinct paid transaction IDs for one client with intersecting original windows count as competing. An absent issued instance is reported after full owned-subscription pagination. `unverified` covers provider, identity or evidence failure. Catch `CONFIG_INVALID`, `INCOMPLETE_SCAN`, sustained `INCOMPLETE` or `IN_PROGRESS`, and missing heartbeat. A signed delivery and acknowledgement rehearsal should record the agreed SLA and operator before activation.

The monitor reads the exact CUP context and matching original 30-day entitlement. An ordinary quote may itself refresh an observation, so capture background confirmation before opening the cabinet for the controlled acceptance purchase. With separate authorization, pay once through the existing storefront, verify one payment, one issued Viva instance and one matching CUP observation before any client call, and then verify an ordinary quote and Resident Day entry. The existing checkout and previously started links are used during the switch. Check rollback with an unfinished order and the same original payment link.
