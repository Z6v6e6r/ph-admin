# CUP206 release and commercial admission

This is a release preparation package for the immutable server 147 topology. The
legacy installer and updater must never replace it. Preserve commit 280cb7c3
through a merge commit. Squashing or rebasing the initial convergence loses the
required ancestry. Changes to the LK FPR digest, studio coverage or required
runtime files need joint LK / CUP review.

## Before an authorized switch

1. Check the exact published main SHA and tree against GitHub and the clean Linux
   build. Require successful runtime, residency contracts, pinned LK consumer and
   binding promotion jobs on that SHA. Keep the previous runtime, unit settings,
   renewer, auditor and their hashes together. Verify the served LK bundles,
   Node-RED flow and effective publication against the approved release record.
   Do not use partial historical recovery payloads to undo a complete CUP release.
2. Verify artifact provenance, then run `sha256sum -c SHA256SUMS` inside the trusted
   downloaded artifact. Extract cup-runtime.tgz to a fresh root-owned, read-only
   runtime directory `/opt/ph-admin-releases/ph-admin-backend-<full SHA>`.
   Copy runtime-manifest.json alongside package.json. Keep configuration outside.
   Check the verified Node executable, database compatibility and rollback plan.
3. From the verified external artifact run the following as the deployment owner.
   Supply the exact main commit, manifest digest from verified CI and the previously
   approved incumbent renewer digest. Never derive approval from the target files.

   ```sh
   python3 -I -B residency/stage.py --source "$SOURCE" --manifest-sha "$MANIFEST_SHA" --incumbent-sha "$INCUMBENT_SHA"
   ```

   This verifies the full inventory and creates a new private staged directory
   under the handoff root. It copies only the pinned seed digest and already
   approved overlap policy from the incumbent. Keep this output off Git and out
   of logs. Staging neither authorizes nor performs installation.
4. Require the previous timer and fresh worker scan to be healthy with zero
   pending or unverified rights, the exact approved overlap and over four hours
   remaining. Rehearse the effective catalog with the staged runtime first.
   Under deployment and admission locks, recheck all preimages. Install the
   content-addressed auditor first, then replace the matching renewer atomically
   and switch the paired service. Preserve file ownership and mode 0600 for
   guard and auditor. Keep the protected seed, stop marker and original window.
   Avoid concurrent timer execution during handoff. Verify PID, working directory,
   listener, health and hashes, then release the admission lock before invoking
   the guard. On an uncertain restart inspect actual state before any retry.

## Optional continuous tenant activation

Install the matching v2-capable runtime, guard, auditor and independent watch together.
First complete the release checks below with the existing v1 window. Confirm the approved
overlaps and rights match the active cohort, leaving expired terms out of the comparison.
Keep the original protected seed. Retain the timed configuration for rollback.

Only on separate authorization for this tenant, use the installed guard with
`--enable-continuous` under the deployment lock. The action requires a valid timed tenant
grant outside the renewal window, fresh runtime checks and a full acceptance audit.
It preserves the approved cutoff, tenant, policy and issue time and atomically switches
to version 2 with `expiresAt` set to JSON null. Verify the readback and subsequent timer
and watch events. Regular timer runs cannot upgrade a timed grant or reopen STOP.

Keep the five-minute timer enabled. For v2 it checks the runtime, recent completed
scan and payment coverage. It repeats the independent provider audit after 16 hours
without a matching timer receipt. The watch alerts at 20 hours without a receipt.
An initial audit after conversion is expected when the operator ran the switch outside
the timer unit. The guard emits an alert on failures. The operator retains responsibility
for STOP on confirmed critical discrepancies. The guard never extends individual rights.

For rollback, issue `--stop` first, verify the serving worker sees STOP, wait for
in-flight writes and reconcile them. Keep the compatible reader and all issued rights.
Restore the previous runtime and guard only after compatibility checks. Restoring
timed activation requires an independently approved valid v1 window. Never reuse
an expired grant or replace a managed file with a generic open marker.

## Acceptance and monitoring

Run the installed guard with `--accept` under the deployment lock after a fresh
worker scan. It verifies all 20 mapped catalog entries and the pinned LK contract,
then reconciles 28 studios with activation disabled. It cannot extend the window.
Verify an authenticated read-only tournament quote, the lower existing price rule,
and automatic timer success separately. `--check` audits only when renewal is due.
For v1 a valid heartbeat does not prove a completed extension. Require a later renewed
event and read back the new expiry. Stop markers and expired windows require
separate operator handling. Never replay a payment or issue an automatic backfill.

After acceptance the paired watch units can be installed with the release.
They emit local systemd failure and journal ALERT events on missing heartbeats,
timer failures, renewal due, runtime drift or unpaid coverage gaps. External
notification delivery is separate. A failed acceptance blocks release sign-off.
Coordinate rollback of the exact prior service and guard pair under both locks,
preserve all current transaction state and repeat verification. Never restore
an old admission, database snapshot or expired window as part of code rollback.
