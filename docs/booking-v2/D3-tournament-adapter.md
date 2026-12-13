# D3 · TOURNAMENT sequential residency adapter

Status: isolated source candidate. No route, feature flag, deployment, provider
write, payment or production change is made by this packet.

## What this closes

The adapter proves one chain before the existing server-owned tournament booking
runs:

1. the durable LK residency order was PAID for the approved 790 RUB product;
2. the CUP-issued right belongs to that order's client and subscription instance;
3. the original tournament selected before the purchase is still the same
   tournament (id, exercise, studio, start and end);
4. the authoritative CUP `BOOK_TOURNAMENT` shadow quote is eligible, for that
   instance and that exact target, and is fresh;
5. the existing `TournamentServerBookingCoordinator` then books once and creates
   at most one checkout for the quote's own final price.

The adapter never evaluates a policy, percentage, rounding rule, FPR selector or
station rule. It copies `basePriceMinor`, `discountMinor` and `finalPriceMinor`
from the CUP quote after proving they are internally consistent. The 50%
tournament rule remains the published residency policy; the FPR gate is not
touched.

## Files

- `src/tournaments/residency-tournament-booking.ts` — contract, pure decision,
  quote mapper and admission mapper.
- `test/residency-tournament-booking.test.ts` — discounted, ordinary, zero,
  level refusal, right-window, target-change, quote-blocker/stale/tamper,
  attempt-reprice/replay and deterministic-binding cases.

## Integration points for Codex A1

1. Build `ResidencyTournamentPurchase` only on CUP from the verified LK order
   (`orderId`, `requestHash`, payment, activation) plus the CUP right
   (`subscriptionInstanceId`, `activeFrom`, `activeTo`). Never accept these
   fields from the browser.
2. Build `ResidencyTournamentTarget` from the CUP tournament and the
   authoritative canonical target, computing `targetDigest` with
   `residencyTournamentDigest` over those exact fields; copy the LK order's
   `originalTarget` id, exercise, station, start and end into
   `purchase.originalTarget`.
3. Evaluate `SubscriptionShadowQuoteService.quote` with
   `action = BOOK_TOURNAMENT` for that instance and target, then map it with
   `residencyTournamentQuoteFromShadow(result, target.targetDigest)`. The quote
   is accepted for 30 seconds; re-evaluate it on the coordinator's fresh
   admission re-read, or keep the same quote short-lived.
4. Call `resolveResidencyTournamentBooking`. For `REFUSED`/`CONFLICT`, stop
   before the coordinator. For `READY`/`BOOKED`/`PAYMENT_PENDING`, call
   `applyResidencyTournamentDecision` and pass the result to the existing
   coordinator. Persist `binding.bindingDigest` with the operation/attempt so a
   later audit can prove the same order/right/target/quote. It is audit evidence,
   not a uniqueness key: a re-quote has a new `evaluatedAt` and therefore a new
   digest. The existing attempt `_id` plus its stored price remains the
   idempotency boundary.
5. LK continuation: after activation, call the CUP endpoint with the residency
   order reference and the original tournament; show the returned final price
   for an explicit confirmation; then run the existing booking/checkout path.
   If the seat is gone, keep the paid right and show the unavailable state; do
   not create another booking automatically.

## Invariants

- One entry per (tournament, client); an existing attempt is never repriced.
- The right must be active now and must cover the tournament end.
- A zero result is accepted only when the authoritative quote returns zero
  (for example a free tournament); it is not synthesised by this adapter.
- `PASS_THROUGH` is the ordinary no-residency path and keeps the organizer's
  configured price byte-for-byte.
- No new collection, index, route, provider call, SKU or price formula.

## Still open outside this packet

- CUP tournament → canonical subscription target projection (event type id and
  dictionary revision) for the exact tournament, and the CUP endpoint that
  exposes the quote/continuation to LK.
- LK client/UI entry and confirmation for ordinary TOURNAMENT; the current
  #590 coverage verifies the original target but does not yet show the
  discounted continuation.
- Independent acceptance by Hermes H2 of the exact branch; the tests are local
  source tests only.

## Verification

```text
cd <worktree>
node_modules/.bin/ts-node test/residency-tournament-booking.test.ts
node_modules/.bin/tsc -p tsconfig.build.json --noEmit --incremental false
```

The second command passed on the branch with exit code 0. The test prints
`residency tournament booking: PASS`.
