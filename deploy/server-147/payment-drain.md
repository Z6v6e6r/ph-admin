# CUP request drain

Set `PHAB_RELEASE_DRAIN_DIRECTORY` on an instrumented CUP instance to the
absolute path of its own systemd `RuntimeDirectory` with
`RuntimeDirectoryMode=0700` and `RuntimeDirectoryPreserve=no`. Use a different
short directory for each concurrently running service. CUP binds a control
socket named `cup-<pid>-<generation>.sock` before initializing the app and
reports `starting` until the business listener is ready and then `standby` until
an authorized release operator opens admission. After an automatic restart,
a fresh generation also requires this check. Directory cleanup belongs to
the service manager. A stale pathname from an abrupt exit cannot block binding
the next generation. With the setting absent, normal startup is unchanged.

The private socket provides `GET /status` and bodyless `POST /open`, `POST /drain`,
`POST /resume` and `POST /seal`. Each POST requires the exact `ETag` from the
current status in `If-Match`. Root and the dedicated service account have
access by filesystem permissions. Stale commands return 412. Invalid transitions and
sealing with active handlers return 409. A sealed instance cannot resume.

Admission is counted before body parsing and authentication. A request that
never enters a handler retires when its response finishes or closes. Once a
handler starts, its ticket stays active until both the handler and the response
have settled, including when a client disconnects. Rejected requests receive
503 with `RELEASE_DRAINING`. They need custody at the ingress. HTTP methods alone do not identify writes, so
the barrier covers both GET and POST handlers.

## Release conditions

- Under the release lock, fence background writers before starting a full
  successor. Standby only fences HTTP. Prove the intended successor is ready
  and that routing can hand over both nginx and Node-RED loopback traffic,
  including existing upstream connections.
  Requests newly arriving during the handoff must be served or held by an
  authorized ingress with preserved original request identity. A 503 is not a
  retry guarantee.
- Read status from the private socket of the incumbent. Match the filename PID
  to systemd MainPID, the response generation to the filename, and verify
  that the process is the intended InvocationID. Open the attested successor
  only under verified worker ownership. After moving admission to the ready
  ingress, drain the incumbent and poll the same generation. A timeout is a reason to keep the process alive.
  A rollback before seal can explicitly resume the same generation.
- Seal only when the incumbent reports zero handlers. Keep the retiring slot
  excluded from ingress independently of its PID. Recheck that the same
  instance is sealed and bind shutdown to that instance, since a unit restart
  can change its identity between a status sample and an unconditional stop.
  Separately fence background workers and asynchronous payment paths that can acknowledge before the handler's work
  completes. For Node-RED /vivatest, prove custody beyond its early HTTP ACK.
  A missing control endpoint, changed generation, or unverified detached path
  blocks the switch. Carry over existing pending or unknown provider outcomes
  and reconcile using the original receipt. A settled local handler can still
  leave the provider outcome unknown after a timeout.
- An incumbent that started without the barrier provides no historical count.
  Installing a proxy while preserving that instance can protect future
  traffic, but does not prove that the earlier cohort completed. Do not stop a
  legacy instance based on a successor's counter, quiet sockets, access-log
  responses, or elapsed time. This mechanism provides no automatic replay and
  cannot establish that the first migration from an uninstrumented runtime is
  safe.

The socket exposes only the process identity, phase, and aggregate active
count. The drain never stores credentials or request bodies.
