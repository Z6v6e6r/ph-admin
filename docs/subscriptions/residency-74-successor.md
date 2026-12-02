# RESIDENCY #74 / ECP #13

This CUP source candidate is based on `658d0b4dca8645e5a32d9ec7277cc91c7ae762fd`
from manifest `4326e4ed4bc10870f2943ca0556702b8de8b93ff17eae9c7b3b8f8875983b1b8`.
The manifest and its release archives retain their existing identities.

## Booking recovery v2

The existing checkout journals the original 7291/839 operation and complete
`includeCanceled=true` preimage before its one provider dispatch. Reopening an
unresolved operation uses the readback path. The admin review and adoption
routes take the hashed attempt ID. Adoption accepts only `candidateId`, `reason`
and `evidenceDigest`, and repeats the complete provider read. The candidate must
be the single current, uncancelled match against the original client, exercise,
wire shape and stored candidate set. The reviewed reason and digests are retained.

The CUP bearer must have an explicit stored `tournaments:residency:link` role
grant for the exact studio. `SUBSCRIPTIONS_RESIDENCY_7291_REVIEW_OPERATORS`
is an operator-managed JSON array of `{reviewerId, providerClientId, tenantId,
studioIds}`; each reviewer must have exactly one binding. The Viva client ID
enforces separation from the purchaser across the two identity namespaces.
The endpoint is behind `SUBSCRIPTIONS_RESIDENCY_7291_BOOKING_RECOVERY_V2_ENABLED`.

Mongo selects link vs expiry using the stored original start and database time
on the same attempt document. The terminal state is `BOOKING_EXPIRED_UNVERIFIED`.
Expiry retains prior observations and releases the exact included claim via a
retryable journal-to-quota transition. It can run when the owner resumes the
attempt, the operator reviews the attempt, or the owner starts a new eligible
checkout against the same right. There is no background sweep. Late observations
retain their original read time and never link. For an operator-linked booking,
payment dispatch requires a fresh, uncancelled provider row and a live cutoff.

## Trusted subscription views

C07-G1 uses the internal `friendship-purchase-readback` route behind
`SUBSCRIPTIONS_C07_G1_VIVA_READBACK_ENABLED`. It authenticates the existing
LK bearer and server integration, then reads Viva `GET /api/v1/transactions/{id}`
and all pages of `GET /api/v1/clients/{id}/subscriptions?includeFinished=true`.
Only one instance with an explicit reference to the exact paid transaction,
buyer and requested Friendship SKU is accepted. Viva dates keep their original
precision, including a date-only value. The response is an observation. Ordinary
LK status/quote wiring and a native purchase-to-instance trace remain pending.

RB-05 imports DeepSeek's corrected domain at `e24ab2bb1201ff5321239d527d41d433d501f36b`.
Released rights block repeat purchases, including when another right has a
confirmed expiry. The v1 policy still permits repeat only after confirmed expiry.
`SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED` enables an internal eligibility read and
the pre-dispatch check in the CUP writer. The check uses complete Viva rights
and transaction pages, and corroborates previous local dispatches against the
same view. A unique per-buyer lease serializes local dispatch preparation before
the provider read. The lease is recoverable while the journal has no dispatch
timestamp. A recorded dispatch retains custody until the paid transaction and
its exact issued instance are observed. Eligibility and a local dispatch slot
both keep commercial admission `STOP`. The legacy direct Viva storefront does
not go through this writer.

## A04 sales boundary

- LK `a178dd821c6440478a30a714969026df316514d2` uses an onboarding registry
  for eight active stations. The direct subscription writer calls Viva's
  tenant-level transactions path with the authenticated buyer and SKU. The
  lifecycle server also creates its WIDGET transaction without a sale studio.
  [Registry](https://github.com/Z6v6e6r/lk/blob/a178dd821c6440478a30a714969026df316514d2/scripts/nodered_onboarding_nodes/fn_onboarding_stations.js#L111-L167)
  [Direct checkout](https://github.com/Z6v6e6r/lk/blob/a178dd821c6440478a30a714969026df316514d2/src/utils/apiClient.ts#L10794-L10839)
  [Lifecycle writer](https://github.com/Z6v6e6r/lk/blob/a178dd821c6440478a30a714969026df316514d2/node-red/custom-nodes/residency-lifecycle-api/lib/residency-lifecycle-provider.mjs#L337-L375)
- CUP `658d0b4dca8645e5a32d9ec7277cc91c7ae762fd` enforces a global admission
  switch on new observations and explicitly requires all-station rights in the
  provider read. These checks do not establish which stations can sell the SKU.
  [Admission switch](https://github.com/Z6v6e6r/ph-admin/blob/658d0b4dca8645e5a32d9ec7277cc91c7ae762fd/src/subscriptions/residency-admission-control.ts#L5-L27)
  [Observation gate](https://github.com/Z6v6e6r/ph-admin/blob/658d0b4dca8645e5a32d9ec7277cc91c7ae762fd/src/subscriptions/residency-observation.repository.ts#L223-L228)
  [Rights scope](https://github.com/Z6v6e6r/ph-admin/blob/658d0b4dca8645e5a32d9ec7277cc91c7ae762fd/src/integrations/viva/viva-admin.service.ts#L705-L743)

A04 requires the authoritative Viva sale path configuration and a sanitized
outside-eight example that links `paymentStudio` to separately proven sale
channel/station provenance. The eight catalog records and all-station right
identify different boundaries.

Four retained sanitized 790 RUB payments show an accounting studio outside
the eight LK stations. The CUP rule in `residency-booking-policy.ts` separately
requires an all-station entitlement. The retained payment rows do not identify
the independently authorized sale station or its sale channel.

## Native original target and RA usage

The frozen LK lifecycle already persists a verified training target before
checkout and stores an opaque order reference for the bank return. Game JOIN
has a trusted pricing read in LK. Its result has no durable purchase binding.
CREATE has a slot/room preflight, and tournament 7291 has a CUP target and
an owner-bound booking journal.
[JOIN custody source](https://github.com/Z6v6e6r/lk/blob/a178dd821c6440478a30a714969026df316514d2/scripts/nodered_subscription_price_preview_nodes/router.js#L285-L313)
[CREATE preflight](https://github.com/Z6v6e6r/lk/blob/a178dd821c6440478a30a714969026df316514d2/scripts/nodered_games_nodes/fn_split_router.js#L753-L800)
[CUP tournament target](https://github.com/Z6v6e6r/ph-admin/blob/658d0b4dca8645e5a32d9ec7277cc91c7ae762fd/src/tournaments/tournament-checkout.service.ts#L481-L498) Each needs its mounted native
purchase/return binding before reporting original-target closure.

The RA writer still recognizes a matching booking and one fewer available visit
as observation. Without a trusted receiving-writer ACK tied to the exact claim
operation, the successor returns `RECONCILE` and creates no new usage receipt.
The existing read path can replay older stored receipts. Native checkout ACK
custody and operation-bound usage remain open.

`SUBSCRIPTIONS_RA_BOOST_RETURN_REFRESH_ENABLED` is off by default. Combined
with the context reader switch, it lets LK read the current Viva purchase
and issued instance for the buyer's durable dispatch ACK. CUP keeps the
original target on the recorded intent. Reconciliation, a conflicting
instance, and a pending usage claim yield no new return action. Friendship
and the RA return refresh require an existing static or sufficiently fresh
cached Viva credential. A readback cannot initiate token acquisition.

## Index readiness and recovery

All new switches are off by default. Before any authorized future enablement,
inspect duplicate groups and validate the exact named partial unique indexes
`residency_7291_unique_booking` on
`residency_7291_checkout_operations(command.tenantId, bookingId)` and
`ra_boost_repeat_dispatch` on
`subscription_ra_boost_intents(tenantId, writer.repeatDispatchKey)`.
The runtime verifies indexes and never creates them in a request.
Provisioning must preserve historical rows and reject duplicates instead of
repairing them. A safe rollback disables the new routes, freezes new dispatch,
retains the journals/indices, and reconciles each existing unresolved operation
before a different build is allowed to create effects. This candidate carries
no deployment or pilot authorization.

### Rollback sequence for the source delta

1. Keep the public STOP and block checkout and staff adoption at CUP ingress.
   The older 7291 handler can hand out an existing bank URL during readback
   even if it cannot submit a new provider POST.
2. Freeze new RA work by turning off the writer, usage, RB-05 dispatch and
   return refresh switches. The older CUP candidate `658d0b4` can write a
   receipt from a booking and a counter delta through its settlement route
   with the usage switch off. The writer must also stay off during a downgrade.
3. Inventory unresolved booking-v2 dispatch, RA buyer leases, RA purchase
   ACK and claim rows with majority reads. Preserve all journals, indexes
   and unresolved operation IDs. A binary lacking the v2 protocol must not
   receive those write paths. Reconcile only through a compatible owner and
   resume only once the previously issued effects are known.
4. Verify the pinned rollback binary, graph, worker/launcher and closed
   public and direct-CUP ingress before reopening any traffic. A synthetic
   flag flip and journal check qualify only the source transition.
