# LK2 station conversations

CUP support owns the inbox. LK2 sends a dedicated service credential and a server-derived
tenant/user digest to the three /api/support/lk2 endpoints. Use a separate SUPPORT_STATIONS_TOKEN
of at least 32 characters on both APIs. A missing credential keeps the CUP endpoint unavailable.
The generic integration endpoint refuses STATION. A WEB client selection continues to move
only its CLIENT dialog. Staff access remains limited by the existing connector and station permissions.
Station replies are read through history. They bypass legacy web push and shared-client outbox delivery.

## Activation and recovery

1. Keep LK2 station support disabled. Check the target web Mongo backend supports transactions
   and has the unique id indexes for clients, dialogs and messages. Standalone Mongo is unsupported.
   Verify the dedicated LK2 directory against canonical CUP station IDs and check for historical
   connector conflicts as described in [station routing](../STATION_CHAT_ROUTES.md). No automatic backfill runs.
2. Apply the LK1 list, event, history and reply exclusions before accepting any LK2 messages.
   Check the active handlers, including the reserved lk2- prefix. Deploy the scope-aware CUP build
   across all writers and reconcilers before enabling the LK2 API for its target tenant.
3. Rehearse A → B → A with synthetic accounts. Confirm distinct IDs and staff answers, including
   after a restart. Confirm a different viewer has zero rows and LK1 still opens the original thread.
   Check the dialog count with a scoped read of support_dialogs by dialogScope STATION and viewer
   prefix. For each returned id verify support_messages by dialogId and clientId, without exporting content.
4. Message id, client creation and dialog projection commit together on the web backend. Repeat
   a timed-out command with its original key only after readback. A changed payload must conflict.
   Monitor STATION_MESSAGE_UNCONFIRMED and SUPPORT_HISTORY_CONTEXT_CHANGED and redacted API metrics.
5. On mismatched access, missing history or delivery outside the thread, disable LK2 station support
   and cut off the dedicated credential. Retain the LK1 exclusions and scope-aware CUP reader and
   reconciliation code. Older CUP writers can collapse the rows on restart. Do not restore them
   against a database containing station dialogs. Preserve all records for reconciliation.

## Staff replies and media

Deploy the matching admin panel together with CUP. Station replies require Idempotency-Key.
The panel retains at most 50 outstanding digest/key pairs for 24 hours within the tab. When
session storage is unavailable only the current page can recover the key. After that window
read the conversation before resending. An acknowledged retry returns the original message.
Staff replies and first-response metrics commit in the same transaction as the dialog.

For photos, verify the existing private versioned store supports conditional creation and HEAD
recovery. LK2 must allow the exact signed photo hostname via SUPPORT_STATIONS_MEDIA_HOST if
it differs from the bridge. Verify both private media stores and the four-image limit end to end.
A retry reuses the same command-scoped key and content hash. A permanent abort after upload
may leave an unreferenced private object. Reconcile against stored references before any
separate retention action. No cleanup is performed on this request path.

The media-aware recovery patch carries the same station-aware backend, including its two
new modules, with the historical SDK pinned. Disable LK2 before recovery. That SDK cannot
supply station reply keys. Resume only after the current panel is restored and tested.
The narrower historical MAX-only recovery is unsuitable once station rows exist.
