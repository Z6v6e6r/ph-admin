# Resident Day booking recovery in MongoDB

The booking link compares the original checkout command and dispatch snapshot with the retained record. MongoDB applies its clock to the stored tournament start time and, for the direct Viva ACK, the stored dispatch lease and admission deadline. The exact existing quota ACK can link the original attempt until the tournament starts. Both paths use the same unique booking index. A concurrent loser returns `PENDING_CONFIRMATION` and cannot proceed to payment in that request.

An unverified attempt expires once MongoDB reaches the stored start. A Viva ACK that arrives late stays attached as evidence to the same attempt. Both expiry and a late ACK leave the original quota record untouched. The public response remains `PENDING_CONFIRMATION`. Provider history discovered through a later read remains advisory. Existing linked records continue through the legacy reader. Timed-out and ambiguous requests cannot submit another booking through this recovery path.

For an included entry, the unique booking link is written before the quota ACK. The original quota can advance only before the MongoDB cutoff, under the same tenant, term, request, owner, and tournament. If the application stops after the booking link, a later eligible request can finish the exact quota ACK from the retained link. A majority read can confirm the same booking if the quota write response was lost. After the cutoff, a booking link without its quota ACK stays pending for reconciliation and cannot proceed to payment.

## Index before application rollout

Run the checks against the approved CUP database with the existing release procedure. Writes in the application require the exact ready index. The runtime checks the index and never creates it.

Use the duplicate and shape read before scheduling the index build. Outputs are counts only.

```javascript
const attempts = db.getCollection("residency_7291_checkout_operations");
attempts.aggregate([
  { $match: { bookingId: { $exists: true } } },
  { $match: { $expr: { $or: [
    { $ne: [{ $type: "$bookingId" }, "string"] },
    { $ne: [{ $type: "$command.tenantId" }, "string"] }
  ] } } },
  { $count: "incompatibleRows" }
]);
attempts.aggregate([
  { $match: { bookingId: { $type: "string" } } },
  { $group: { _id: { tenant: "$command.tenantId", booking: "$bookingId" }, n: { $sum: 1 } } },
  { $match: { n: { $gt: 1 } } },
  { $count: "duplicateGroups" }
]);
```

Both aggregations must return no count. Abort on duplicates, incompatible rows or an existing index with a conflicting shape. Address those records under their separate reconciliation authority. Build the approved index while the existing release serves requests. Any duplicates introduced before commit cause the unique build to fail.

```javascript
attempts.createIndex(
  { "command.tenantId": 1, bookingId: 1 },
  { name: "residency_7291_unique_booking", unique: true,
    partialFilterExpression: { bookingId: { $type: "string" } } }
);
attempts.getIndexes().filter(index => index.name === "residency_7291_unique_booking");
```

The same index command can be run again after an interrupted build once the duplicate and shape checks pass. Verify the exact named unique partial index before switching the application. Serialize the writer handover and confirm the departing process has drained its in-flight Resident Day requests. In particular, capture attempts whose quota is `BOOKING_LINKED` or `PAYMENT_DISPATCHED` without the corresponding checkout stage. Treat an unknown provider result as pending and preserve the original keys.

Check the existing admission settings, booking and transaction counts by original attempt, and endpoint health after switching. On application rollback, drain the newer writer before restarting the older one. Retain the index and all stored evidence. A partially linked original without its quota ACK cannot advance through the older payment path, and the older code leaves `BOOKING_EXPIRED_UNVERIFIED` pending. Reconcile these records and existing stuck payments using their original keys and provider evidence.
