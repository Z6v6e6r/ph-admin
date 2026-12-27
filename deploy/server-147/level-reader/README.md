# CUP206 rating reader

The socket starts a fresh selector for each request. The systemd working directory is
always /opt/ph-level. The selector checks the root-owned handoff pins, both reader
hashes, the live API generation and the complete immutable runtime inventory before
entering the release directory. The existing reader verifies the process directory
again and drops privileges. No timer, credential, policy, account or rating is written.

## One-time enrollment

Use the approved Linux artifact and its verified SHA256SUMS. Check the source,
host, reader, socket and existing overrides, preserve their hashes and contents,
and exclude concurrent deployments and scheduled jobs under the release locks.
Rehearse both active and rollback releases with the packaged selector and approved
digests. The files must be immutable, root-owned, and match the full CI inventory.

    python3 -IB level-reader/select-release.py --verify-release "$SOURCE" "$MANIFEST_SHA"
    python3 -IB level-reader/select-release.py --check

Under explicit approval install select-release.py as /opt/ph-level/select-release.py
(root 0444), then zz-cup-level-reader.conf in /etc/systemd/system/ph-level-read@.service.d/
(root 0600). Publish each by atomic no-clobber rename or link on the same filesystem.
Keep all earlier overrides. Run systemctl daemon-reload. Never restart CUP for enrollment.
On failure restore the previous verified configuration under the same locks. If a static
directory was already stale, use only a separately authorized override for the verified
live version. Check for concurrent changes before removing owned files.

## Every promotion and rollback

Use the paired runtime and renewer. The stage command verifies enrolled files and
the candidate before preparing a handoff. Preflight the rollback release too.
Schedule the switch between synchronization cycles. During an incomplete switch
a read may fail closed. The next request evaluates the current pair from scratch.
An incompatible manifest, modified script, writable file or missing dependency
blocks acceptance. Preserve the last working pair for rollback.

Do not append per-release WorkingDirectory overrides. Replace legacy checks of
the reader's static unit directory against the API with all of these checks.

1. Confirm the effective ph-level-read@probe.service directory is /opt/ph-level,
   the sole ExecStart matches the packaged drop-in, the sandbox and socket are
   unchanged, and there is no pending reload.
2. Run /usr/bin/python3 -IB /opt/ph-level/select-release.py --check and require
   its output to equal the approved API directory. Repeat after any rollback.
3. Through /run/ph-level-read.sock request a single fresh synthetic UUID in a
   JSON array. Require [null] within the 15 second client deadline. Verify the
   scheduled sync and compare source revisions, missing ratings and duplicate
   events. Do not retry writes or recalculate ratings to test a read.
