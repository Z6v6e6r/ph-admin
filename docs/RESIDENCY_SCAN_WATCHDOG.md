# Residency scan watchdog

Watch structured logs for `residency_scan_watchdog`. This is a diagnostic event.
Only completed reconciliation evidence may satisfy the existing release gate.
The watchdog does not authorize activation, admission changes or provider writes.

- `FAILED` discards a partial cursor after an unexpected rejection. The next
  discovery follows the regular interval (30 s in activate, 120 s in monitor).
- `READ_TIMEOUT` marks a bounded read. Inspect the reported stage and check
  the next cycle for a fresh result. A timed-out read can still settle later.
- `STALLED` means the cycle has not settled within 180 seconds. Check whether
  the stage is free or binding and whether activation was enabled. A possible
  write retains ownership until it settles. Do not start a parallel worker,
  replay an uncertain write or restart merely to clear the alarm.
- `LATE_COMPLETION` discards an expired cursor and schedules fresh discovery.
  The late result cannot certify a complete scan.

Alert on stalled cycles, repeated failures or timeouts and missing fresh full
scans. A blocked event loop or process loss also requires external freshness
monitoring. For unresolved writes, reconcile durable evidence read-only and
escalate to the owner before any recovery operation. For rollback, confirm no
in-flight owner and use the previously verified runtime under release controls.
