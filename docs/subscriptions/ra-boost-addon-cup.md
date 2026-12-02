# RA Boost add-on binding (CUP)

Owner: CUP subscription domain. Audience: LK1 sequential checkout owner (Codex #13)
and the ECP #6 record. Status: **candidate**, isolated on the accepted STOP base
`#181` (`d0bd83f1`). This change publishes nothing, sells nothing, charges nothing
and creates no live type, mapping, publication or instance.

## Canonical terms

| Parameter | Value | Source |
| --- | --- | --- |
| Viva product | `aa5f492e-17d1-4f02-be28-16dad1660f84` | live product read, ECP #6 |
| Package amount | `880000` minor = 8 800 ₽ | live `cost`; `RA_BOOST_PRICE_MINOR` |
| Visits | 7 | live `visits`; ECP #6 PR #553 |
| Validity | 7 days | live `validityDays` |
| Activation | 1 day | live `activationDays` |
| Type / variant / applies to | `GROUP` / `BY_VISITS` / `BOOKING` | live read |
| Studio scope | no studio limitation | live `hasStudioLimitation:false` |
| Direction / type scope | 22 directions, 6 types | the same selectors the shipped storefront pins |
| Storefront card | `ra-boost`, billing `weekly`, `/sub_hab` | `VITE_SUB_HAB_RA_BOOST_SALE` |

8 800 ₽ is the price of the **product**. The price of the activity is a separate
quote and is never folded into the product amount.

## What this patch adds

`src/subscriptions/ra-boost/` is a self-contained, framework-free domain module:

- `ra-boost-addon-binding.ts` — `assertRaBoostProviderProduct` (exact provider-term
  guard), `buildRaBoostAddOnPolicyCandidate` (check-only 7-day draft policy with no
  money benefit), `raBoostAddOnPolicyBlockers`, `assertRaBoostCombinedOffer`
  (one card, base never recharged, separate participation quote), frozen
  `RA_BOOST_ADDON_CAPABILITY_MANIFEST` with its capability digest.
- `ra-boost-repeat-purchase.ts` — RB-05 evaluation, fail-closed.
- `ra-boost-sequential-purchase.ts` — purchase → PENDING_ACTIVATION → ACTIVE →
  return to the original activity, plus purchase replay.
- `ra-boost-addon-context.ts` — one read-only context projection
  (`RA_BOOST_ADD_ON_CONTEXT`) for LK1 / Node-RED.

Nothing here takes a repository, a provider client or a Nest dependency, so it can be
unit-tested without Mongo, Viva or a running CUP.

## Provider binding

`assertRaBoostProviderProduct` rejects any product that differs from the canonical
terms: amount, discount price, validity days, validity months, visits, activation days,
type, variant, applies-to, studio limitation, studio list, day/time limitations,
freezing, internal-only or hidden sale, and the exact direction/type selector sets.
The returned `termsDigest` pins the exact terms the binding was checked against.

The draft policy carries `providerBinding {provider:'VIVA', externalId:'aa5f492e…',
referenceKind:'PRODUCT_CANDIDATE'}`, `validityDays 7`, an activation window of one day,
one usage unit per booking, no enabled benefit rule, one purchase per client, one
concurrent subscription, no renewal, no gift, no transfer, no installments, no promo
codes, and `ALL_STATIONS` access without surcharge.

A **benefit rule with `category:'ADD_ON_PRODUCT'` cannot be published yet**: the
runtime contract requires `productTypeIds` for an enabled add-on rule, and the RA Boost
Viva product type id is not evidenced. The add-on purchase is therefore authorized by
the provider sale binding, not by a CUP discount rule. Do not invent a product type id.

## RB-05 — repeat purchase

The accepted fact for ECP #6 is that **no repeat-purchase rule exists**. CUP holds no
rule keyed by the RA Boost product id, and the shipped storefront only checks provider
terms, not an existing right. Today's effective behaviour is an unrestricted new
purchase while an earlier right may still exist. Provider-side duplicate-purchase
enforcement is unproven.

| Option | Meaning | Approved |
| --- | --- | --- |
| `R0_DENY_WHILE_RIGHT_EXISTS` | No second Boost while a paid right exists | no (recommended default) |
| `R1_ALLOW_AFTER_EXHAUSTION` | Renewal once every visit is used | no |
| `R2_ALLOW_STACKING` | A second Boost may run in parallel | no |

`evaluateRaBoostRepeatPurchase` is fail-closed: only R0 is executable, and any other
option returns `RB05_DECISION_NOT_APPROVED` instead of a purchase path.

Under R0 a new purchase is blocked while any right is `PENDING_ACTIVATION`, `ACTIVE`,
`FROZEN`, `REFUND_PENDING`, or `EXPIRED` with unused visits. It is allowed when the
right is gone: `EXPIRED` with zero visits, `REFUNDED`, `CANCELLED`,
`CANCELLED_PRE_ACTIVATION`, `REVOKED`. That is a new purchase, not a repeat one.

Approving R1 or R2 is an owner decision and a separate change.

## Sequential purchase contract

Anchors: activation starts `activationDays` (1) after the confirmed payment; validity
runs 7 days from activation. Both instants are returned so the caller can show the
exact deadline.

| State | Return to the original activity |
| --- | --- |
| `PAYMENT_PENDING` | denied `RA_BOOST_PAYMENT_PENDING` |
| `PENDING_ACTIVATION` | denied `RA_BOOST_ACTIVATION_PENDING` (safe refusal, not a UI defect) |
| `PENDING_ACTIVATION_EXPIRED` | denied `RA_BOOST_ACTIVATION_DEADLINE_PASSED` |
| `ACTIVE` | allowed: same activity, `productChargeMinor 0`, one usage unit, no second payment, no second visit |
| `FROZEN`, `EXPIRED`, `REFUNDED`, `CANCELLED`, `REVOKED` | denied `RA_BOOST_NOT_ACTIVE` |

The context projection refuses an instance whose `activeTo` differs from
`purchasedAt + activationDays + validityDays` (`RA_BOOST_CONTEXT_VALIDITY_MISMATCH`),
so a provider-side validity shift cannot silently widen the add-on.

Additional guards: a foreign tenant or provider client is rejected before anything
else; a different `exerciseId`, `startsAt` or booking kind is
`RA_BOOST_ACTIVITY_MISMATCH`; zero remaining visits is `RA_BOOST_VISITS_EXHAUSTED`.
A repeated return for the same purchase and activity is `RA_BOOST_RETURN_REPLAYED`
with `usageUnits 0`, so a lost acknowledgement never becomes a second visit.
`resolveRaBoostPurchaseReplay` does the same for the purchase itself.

## Integration points for Codex (#13)

This patch deliberately does **not** touch files Codex is editing
(`subscriptions.module.ts`, `subscriptions.controller.ts`,
`subscription-runtime-context.service.ts`, `subscriptions.repository.ts`,
`residency-*.ts`, `tournaments/*`). Wiring is a thin, explicit step:

1. **Persistence** — store the purchase intent
   `{intentId, purchaseKey, tenantId, providerClientId, activity, purchasedAt,
   providerProductId, productAmountMinor}` and the return records
   `{purchaseKey, returnKey, exerciseId, startsAt, bookingKind, recordedAt}`, with a
   unique index on `(tenantId, purchaseKey)` and `(purchaseKey, returnKey)`.
   Suggested collection: `subscription_ra_boost_intents`.
2. **Route** — `POST trusted-shadows/ra-boost-addon-context` in
   `SubscriptionTrustedShadowController`, behind the existing integration token plus a
   new flag `SUBSCRIPTIONS_RA_BOOST_ADDON_CONTEXT_ENABLED`. Resolve the instance with
   the existing runtime context service, then call `buildRaBoostAddOnContext` and return
   its value unchanged.
3. **Purchase gate** — before creating a RA Boost checkout, call
   `evaluateRaBoostRepeatPurchase` with the client's existing rights and deny on
   `allowed:false`. Do not enable R1/R2.
4. **Publication stays closed** — do not set
   `SUBSCRIPTIONS_PUBLICATION_ENFORCEMENT_ADAPTER_VERSION` to any RA Boost adapter, and
   do not publish the draft policy. The preview-only adapter from #157 remains
   `RA_BOOST_PREVIEW_ONLY`.

The context is a pure projection: the consumer must re-resolve it rather than cache it,
and it proves no provider state by itself.

## Verification

- `./node_modules/.bin/ts-node test/ra-boost-addon.test.ts` → `54 checks passed`
  (provider terms, DTO-valid draft policy, policy widening, one-card rules, the whole
  RB-05 matrix, lifecycle anchors, return guards, replay, context projection).
- `./node_modules/.bin/tsc -p tsconfig.build.json --noEmit --incremental false` → clean.

Not run: MongoDB tests, CUP build with `dist/` emission, production quote, real payment,
activation and any provider write.

## Open items

| Item | Owner | Closing criterion |
| --- | --- | --- |
| RB-05 decision (R0/R1/R2) | product owner | recorded decision; only then change the evaluation |
| Viva add-on `productTypeId` | CUP + Viva admin | evidenced id, then an `ADD_ON_PRODUCT` benefit rule may be modelled |
| Provider duplicate-purchase behaviour | Viva admin | read-only evidence of what Viva does on a second purchase |
| Production sequential UAT | Release-UAT | one ordinary quote after activation, same `exerciseId`, no second payment or visit |
