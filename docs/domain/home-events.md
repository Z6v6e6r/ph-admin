# Home events in CUP

CUP publishes a read-only event projection for the authenticated PadlHub Home feed.
The CUP tournaments team owns publication. Provider and local booking owners still
validate registration, price, player level and capacity when a user takes an action.

## Data flow

- `CUP_HOME_EVENTS_REFRESH_ENABLED=true` enables the background publisher. Default is off.
  Only enable it for the intended local-padel CUP deployment. The fixed rolling window
  covers today and the next 14 Moscow calendar days.
- Every four seconds a worker considers the next day. One Mongo lease per date fences
  overlapping processes. A process waits for its own previous read. The nearest three
  days normally renew once per minute, later days every three minutes. The public
  Viva calendars (network, St Petersburg, Lyubertsy and Zavidovo) are fetched in
  two pairs without credentials. The last two require a studio-specific request. Each
  attempt has a nine-second governor deadline, with circuit breaking and backoff.
  All four calendars must validate. Failed requests, partial pages and conflicting duplicates
  leave the published version intact. A cancellation or hidden copy suppresses the event
  in all calendars. A successful empty day clears cancellations.
- Every minute CUP also publishes its public tournament list from a single persisted
  tournament snapshot and the local custom tournament collection. The existing
  tournament snapshot producer remains responsible for refreshing that source.
  Source-linked tournaments require an active source. Standalone local tournaments
  remain independent. Missing or old source dates produce partial coverage.
- Only allowlisted fields are persisted. No rosters, notes, contacts, raw payloads or
  authentication data belong in the projection. Trainer display names are public
  schedule labels. Private and personal sessions are excluded. The viewer-specific
  feed and local Games stay in LK2.

## Read contract

Use the server-only GET `/api/internal/home-events?tenant=local-padel&from=YYYY-MM-DD&to=YYYY-MM-DD`
via the existing CUP API prefix. Send `X-Cup-Home-Events-Token` with a dedicated
high-entropy secret of at least 32 characters from `CUP_HOME_EVENTS_TOKEN`. Never use
a user JWT, an admin key or the Viva credential. Never forward the header to a client.
Missing configuration fails closed. Requests cover one to seven days within the rolling window.

Version 1 returns the tenant and range, generation time, available training days with
refresh times, public tournament summaries and `tournamentsAvailable`. A missing day is
different from a successfully refreshed empty day. Reads exclude records older than
ten minutes. The GET only reads Mongo by bounded IDs and never calls a provider, asks
a worker to refresh, updates a lease or creates an index.

## Activation and recovery

1. Deploy compatible CUP code with publishing disabled. Separately authorize the
   Mongo change and the two server secret bindings before activation. In the existing
   configured tournaments DB use `home_schedule_days_v1` with the built-in unique
   `_id` only. If automatic collection creation is restricted, provision this empty
   collection through the approved database process. No changes to existing rows,
   new secondary indexes, startup migration or historical backfill are needed.
2. Require the existing tournament snapshot read model, a working background snapshot
   producer and the correct database. Enable the publisher and verify
   `home_schedule_refresh` and `home_tournaments_published`. Investigate
   `home_schedule_refresh_failed` and `home_tournaments_publish_failed` before rollout.
   Repeat publication to verify replacement in place. There are at most 16 rotating
   day slots plus a single tournament projection for this tenant.
3. Check dates and coverage with a read-only query that excludes payloads.

```js
db.home_schedule_days_v1.find(
  { tenant_id: "local-padel" },
  { _id: 1, date: 1, refreshedAt: 1, leaseUntil: 1, retryAfter: 1, "tournamentWindow.validUntil": 1 }
).sort({ date: 1 })
```

4. Verify a warm week, a date crossing midnight, an empty date and a simulated outage.
   Then release the LK2 API before its Web client. Older clients keep their protocol.
   Check that opening Home cannot trigger provider traffic. Review the background
   switch and the four calendars when CUP takes primary ownership of training events.
5. Roll back the Web consumer first, then the LK2 API. Disable publication and return
   to the previous CUP code if needed. The additive collection can stay in place.
   Expired leases recover automatically. Rebuild stale slots via the publisher.
   No rollback deletes data or changes registration state.
