// CL-06. Synthetic acceptance model only. Authority, clock and durable writes are test doubles.
import { isDeepStrictEqual } from 'node:util';

const validId = id => typeof id === 'string' && /^[A-Z][A-Z0-9_-]{0,39}$/.test(id);
const instant = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const amount = n => Number.isSafeInteger(n) && n >= 0;
const routes = new Map([
  ['CLUB-L/C1', ['LYUBERTSY', 'COURT-1', 'PADLHUB']],
  ['CLUB-L/C2', ['LYUBERTSY', 'COURT-2', 'LUNDA']],
  ['CLUB-T/C3', ['TEREKHOVO', 'COURT-3', 'LUNDA']]
]);
function check(ok, code = 'INVALID_FACT') {
  if (!ok) throw new Error(code);
}
function slot(input) {
  const { club, court, start, end } = input;
  check(validId(club) && validId(court) && instant(start) && instant(end) && start < end);
  const route = routes.get(club + '/' + court);
  check(route, 'UNMAPPED_COURT');
  return { club, court, start, end, station: route[0], resource: route[1], pool: route[2] };
}
function overlaps(a, b) {
  return a.station === b.station && a.resource === b.resource && a.start < b.end && b.start < a.end;
}

export function sampleSlot(court = 'C1') {
  return { club: 'CLUB-L', court, start: '2027-01-03T11:00:00.000Z', end: '2027-01-03T12:00:00.000Z' };
}

export function sampleOrder() {
  return { kind: 'ORDER', owner: 'LUNDA', id: 'EXT-1', version: 1, status: 'ACTIVE', slot: sampleSlot('C2'),
    people: [{ role: 'PAYER', stableId: null }],
    money: { paid: 320000, refunded: 0, currency: 'RUB', status: 'PAID', at: '2027-01-03T08:55:00.000Z' } };
}

// Detached proof of fixture origin, never a provider authentication protocol.
// The payload is snapshotted. A client cannot authenticate a body by adding a verified boolean.
function syntheticAuthority() {
  const issued = new WeakMap();
  return {
    seal(origin, payload) {
      const envelope = Object.freeze({});
      issued.set(envelope, { origin, payload: structuredClone(payload) });
      return envelope;
    },
    read(origin, envelope) {
      const item = issued.get(envelope);
      check(item?.origin === origin, 'UNTRUSTED_SOURCE');
      return structuredClone(item.payload);
    }
  };
}

// A source revision is a full snapshot, never a delta or a new capture.
function importOrder(draft, event) {
  const { id, version, status, people, money } = event;
  check(event.owner === 'LUNDA' && !Object.hasOwn(event, 'key'), 'AMBIGUOUS_ORIGIN');
  check(validId(id) && Number.isSafeInteger(version) && version > 0);
  check(['ACTIVE', 'CANCELLED'].includes(status) && Array.isArray(people) && people.length > 0);
  const interval = slot(event.slot);
  const { paid, refunded, currency, status: paymentState, at } = money;
  check(instant(at) && currency === 'RUB' && ['UNKNOWN', 'PAID', 'PARTIAL_REFUND', 'REFUNDED', 'UNPAID'].includes(paymentState));
  check((paid === null || amount(paid)) && (refunded === null || amount(refunded)));
  if (paid !== null && refunded !== null) {
    check(refunded <= paid, 'EXCESS_REFUND');
    if (paymentState !== 'UNKNOWN') check(paymentState === (paid === 0 ? 'UNPAID' :
      refunded === 0 ? 'PAID' : paid === refunded ? 'REFUNDED' : 'PARTIAL_REFUND'), 'MONEY_CONFLICT');
  }
  const roles = new Set();
  const participants = people.map(({ role, stableId }) => {
    check(['PAYER', 'PLAYER'].includes(role) && !roles.has(role));
    roles.add(role);
    check(stableId === null || validId(stableId));
    // The fixture uses one organization and one partner account across two clubs.
    const guest = stableId ? 'PERSON/' + stableId : 'TEMP/' + id + '/' + role;
    return { role, guest };
  }).sort((a, b) => a.role.localeCompare(b.role));
  const order = { id, version, status, slot: interval, participants, seller: 'LUNDA',
    money: { paid, refunded, currency, status: paymentState, at, source: 'LUNDA_SNAPSHOT' } };
  const old = draft.orders.get(id);
  if (old && old.version > version) return 'STALE';
  if (old?.version === version) {
    check(isDeepStrictEqual(old, order), 'CONFLICTING_VERSION');
    return 'DUPLICATE';
  }
  if (old) check(old.slot.club === interval.club, 'CLUB_CHANGED');
  for (const { guest } of participants) {
    if (!draft.guests.has(guest)) draft.guests.set(guest, { id: guest, login: false, customer: null });
  }
  draft.orders.set(id, order);
  if (status === 'ACTIVE') {
    for (const row of draft.bookings.values()) {
      if (row.status !== 'CLOSED' && [row.slot, row.desired].some(s => s && overlaps(s, interval)))
        draft.reviews.add(row.id);
    }
  }
  return old ? 'UPDATED' : 'CREATED';
}

export function lundaFixture({ atomicBlock = false, approveShared = false, atomicMove = false,
  networkReserve = false, vivaTimeBlock = false } = {}) {
  const shared = atomicBlock === true && approveShared === true;
  const source = syntheticAuthority();
  let state = {
    now: '2027-01-03T09:00:00.000Z', cursor: 0, complete: false,
    orders: new Map(), guests: new Map(), bookings: new Map(), blocks: new Map(),
    commands: [], payments: new Map(), reviews: new Set(), visits: new Map()
  };
  let failNext = false;
  function transaction(change) {
    const draft = structuredClone(state);
    const result = change(draft);
    if (failNext) {
      failNext = false;
      throw new Error('COMMIT_FAILED');
    }
    state = draft;
    return structuredClone(result);
  }

  function booking(draft, id) {
    const row = draft.bookings.get(id);
    check(row, 'UNKNOWN_BOOKING');
    return row;
  }

  function enqueue(draft, row, action, desired) {
    const key = row.id + '-' + (row.generation + 1);
    row.generation++;
    row.command = key;
    row.status = 'PENDING';
    row.desired = desired;
    draft.commands.push({ key, action, booking: row.id, block: row.block, slot: desired });
  }

  function canHold(draft, desired, except) {
    check(shared || desired.pool === 'PADLHUB', 'POOL_SEPARATED');
    if (shared && !except) check(draft.complete, 'SYNC_REQUIRED');
    for (const row of draft.bookings.values()) {
      if (row.id === except || row.status === 'CLOSED') continue;
      check(![row.slot, row.desired].some(s => s && overlaps(s, desired)), 'OVERLAP');
    }
    for (const order of draft.orders.values()) {
      check(order.status !== 'ACTIVE' || !overlaps(order.slot, desired), 'OVERLAP');
    }
    for (const block of draft.blocks.values()) {
      if (block.status === 'ACTIVE' && (!except || block.owner !== except))
        check(!overlaps(block.slot, desired), 'OVERLAP');
    }
  }

  function close(draft, row) {
    row.status = 'CLOSED';
    row.command = null;
    row.desired = null;
    if (draft.visits.get(row.id) === 'RESERVED') draft.visits.delete(row.id);
    if (row.paid > row.refunded || draft.visits.has(row.id)) draft.reviews.add(row.id);
  }

  function blockObservation(draft, event) {
    const { id, key, version, status } = event;
    check(validId(id) && Number.isSafeInteger(version) && version > 0);
    check(['ACTIVE', 'CANCELLED', 'EXPIRED'].includes(status));
    const interval = slot(event.slot);
    const previous = draft.blocks.get(id);
    if (previous && previous.version > version) return 'STALE';
    const own = event.owner === 'PADLHUB';
    check(own || event.owner === 'FOREIGN');
    const command = own && draft.commands.find(c => c.key === key);
    if (own) check(command && command.slot.club === interval.club, 'UNVERIFIED_BLOCK');
    const owner = own ? command.booking : null;
    const block = { id, version, status, owner, slot: interval, key: own ? key : null };
    if (previous) {
      check(previous.owner === owner, 'FOREIGN_BLOCK');
      if (previous.version === version) {
        check(isDeepStrictEqual(previous, block), 'CONFLICTING_VERSION');
        return 'DUPLICATE';
      }
    }
    if (!own) {
      draft.blocks.set(id, block);
      return 'FOREIGN';
    }
    const row = booking(draft, owner);
    check(!row.block || row.block === id, 'BLOCK_ID_MISMATCH');
    check(isDeepStrictEqual(command.slot, interval), 'BLOCK_SLOT_MISMATCH');
    if (status === 'ACTIVE') {
      check(command.action !== 'RELEASE' && row.status !== 'CLOSED', 'INVALID_BLOCK_STATE');
      check(row.command === key || (row.command === null && row.lastKey === key), 'STALE_COMMAND');
      canHold(draft, interval, owner);
      row.block = id;
      row.slot = interval;
      if (interval.start < row.deadline) row.deadline = interval.start;
      row.lastKey = key;
      row.command = null;
      row.desired = null;
      row.status = draft.now >= row.deadline && row.status !== 'CONFIRMED' ? 'VERIFY_EXPIRY' :
        (row.status === 'CONFIRMED' ? 'CONFIRMED' : 'READY');
    } else {
      check((row.command ?? row.lastKey) === key, 'STALE_COMMAND');
      row.block = id;
      close(draft, row);
    }
    draft.blocks.set(id, block);
    return row.status;
  }

  function apply(draft, event) {
    check(event && (event.kind === 'ORDER' || event.kind === 'BLOCK'));
    return event.kind === 'ORDER' ? importOrder(draft, event) : blockObservation(draft, event);
  }

  function eligible(draft, row) {
    check(row.status === 'READY' && row.block && draft.now < row.deadline, 'NOT_READY');
    check(!draft.reviews.has(row.id), 'RECONCILE_FIRST');
    if (shared) check(draft.complete, 'SYNC_REQUIRED');
    const active = draft.blocks.get(row.block);
    check(active?.owner === row.id && active.status === 'ACTIVE' &&
      isDeepStrictEqual(row.slot, active.slot), 'BLOCK_LOST');
    canHold(draft, row.slot, row.id);
  }

  return {
    // Test harness only. A real integration must authenticate before it supplies an envelope.
    seal: source.seal,
    failNextCommit() { failNext = true; },
    snapshot() { return structuredClone(state); },
    receive(envelope) {
      return transaction(draft => apply(draft, source.read('LUNDA', envelope)));
    },
    sync(envelope) {
      const { from, to, complete, items } = source.read('LUNDA_SYNC', envelope);
      if (from !== state.cursor || !Number.isSafeInteger(to) || to <= from ||
        !Array.isArray(items) || typeof complete !== 'boolean') {
        state.complete = false;
        throw new Error('CURSOR_GAP');
      }
      state.complete = false;
      return transaction(draft => {
        draft.complete = complete;
        const outcomes = items.map(event => apply(draft, event));
        draft.cursor = to;
        return outcomes;
      });
    },
    link(envelope) {
      const { guest, customer, verified } = source.read('IDENTITY', envelope);
      return transaction(draft => {
        const row = draft.guests.get(guest);
        check(row && verified === true && validId(customer), 'PROOF_REQUIRED');
        check(!row.customer || row.customer === customer, 'IDENTITY_CONFLICT');
        row.customer = customer;
      });
    },
    history(subject) {
      return [...state.orders.values()].filter(o => o.participants.some(({ guest }) =>
        (state.guests.get(guest).customer ?? guest) === subject)).map(o => o.id);
    },
    syncGap() { state.complete = false; },
    advance(now) {
      check(instant(now) && now >= state.now);
      transaction(draft => {
        draft.now = now;
        for (const row of draft.bookings.values()) {
          if (now >= row.deadline && !['CONFIRMED', 'CLOSED'].includes(row.status)) row.status = 'VERIFY_EXPIRY';
        }
      });
    },
    request({ id, slot: input, visit = false }) {
      check(validId(id) && typeof visit === 'boolean');
      const interval = slot(input);
      const old = state.bookings.get(id);
      if (old) {
        check(isDeepStrictEqual(old.initial, interval) && old.visit === visit, 'KEY_CONFLICT');
        return structuredClone(old);
      }
      return transaction(draft => {
        check(interval.start > draft.now, 'PAST_SLOT');
        canHold(draft, interval);
        if (visit) {
          check(networkReserve === true, 'RESERVE_UNPROVEN');
          check(!draft.visits.size, 'LAST_VISIT_BUSY');
          draft.visits.set(id, 'RESERVED');
        }
        const row = { id, slot: interval, initial: interval, visit, generation: 0,
          deadline: new Date(Math.min(Date.parse(interval.start), Date.parse(draft.now) + 600000)).toISOString(),
          block: null, paid: 0, refunded: 0, seller: 'PADLHUB' };
        draft.bookings.set(id, row);
        enqueue(draft, row, 'CREATE', interval);
        return row;
      });
    },
    timeout(id, key) {
      transaction(draft => {
        const row = booking(draft, id);
        check(key && row.command === key, 'STALE_COMMAND');
        row.status = 'UNKNOWN';
      });
    },
    refuse(envelope) {
      const { key, definitive } = source.read('LUNDA_REFUSAL', envelope);
      return transaction(draft => {
        const cmd = draft.commands.find(c => c.key === key);
        check(cmd && definitive === true, 'RECONCILE_FIRST');
        const row = booking(draft, cmd.booking);
        check(row.command === key, 'STALE_COMMAND');
        if (cmd.action === 'CREATE') close(draft, row);
        else if (cmd.action === 'MOVE') {
          row.command = null;
          row.desired = null;
          row.status = draft.now < row.deadline ? 'READY' : 'VERIFY_EXPIRY';
        } else {
          row.status = 'UNKNOWN';
          draft.reviews.add(row.id);
        }
        return row.status;
      });
    },
    move(id, input) {
      return transaction(draft => {
        check(atomicMove === true, 'MOVE_UNPROVEN');
        const row = booking(draft, id);
        eligible(draft, row);
        const desired = slot(input);
        check(desired.start > draft.now && desired.club === row.slot.club && !isDeepStrictEqual(desired, row.slot));
        canHold(draft, desired, id);
        enqueue(draft, row, 'MOVE', desired);
        return row;
      });
    },
    cancel(id, blockId) {
      return transaction(draft => {
        const row = booking(draft, id);
        const block = draft.blocks.get(blockId);
        check(blockId === row.block && block?.owner === id && block.status === 'ACTIVE' &&
          isDeepStrictEqual(block.slot, row.slot), 'FOREIGN_BLOCK');
        check(!row.command && ['READY', 'CONFIRMED', 'VERIFY_EXPIRY'].includes(row.status), 'RECONCILE_FIRST');
        enqueue(draft, row, 'RELEASE', row.slot);
        return row;
      });
    },
    useVisit(id) {
      transaction(draft => {
        const row = booking(draft, id);
        eligible(draft, row);
        check(row.visit && draft.visits.get(id) === 'RESERVED', 'NO_RESERVATION');
        draft.visits.set(id, 'CONSUMED');
        row.status = 'CONFIRMED';
      });
    },
    // Observations of money that has already moved. No API for creating an invoice or charging.
    payment(envelope) {
      const { id, booking: orderId, type, minor, at, currency, original } = source.read('PADLHUB', envelope);
      check(validId(id) && validId(orderId) && ['CAPTURE', 'REFUND'].includes(type) &&
        instant(at) && amount(minor) && minor > 0 && currency === 'RUB');
      check(type === 'CAPTURE' ? original === null : validId(original));
      const fact = { id, booking: orderId, type, minor, at, currency, original, seller: 'PADLHUB' };
      return transaction(draft => {
        const row = booking(draft, orderId);
        if (draft.payments.has(id)) {
          check(isDeepStrictEqual(draft.payments.get(id), fact), 'PAYMENT_CONFLICT');
          return 'DUPLICATE';
        }
        if (type === 'REFUND') {
          const prior = draft.payments.get(original);
          check(prior?.type === 'CAPTURE' && prior.booking === orderId, 'UNBOUND_REFUND');
          check(minor <= row.paid - row.refunded, 'EXCESS_REFUND');
          row.refunded += minor;
        } else {
          check(!row.paid, 'SECOND_CAPTURE');
          row.paid = minor;
          try {
            check(!row.visit && at < row.deadline && at <= draft.now);
            eligible(draft, row);
            row.status = 'CONFIRMED';
          } catch {
            draft.reviews.add(orderId);
          }
        }
        draft.payments.set(id, fact);
        return draft.reviews.has(orderId) ? 'REVIEW' : row.status;
      });
    },
    totals() {
      function sum(records) {
        let knownNet = 0, missing = 0;
        for (const { paid, refunded } of records) {
          if (paid === null || refunded === null) missing++;
          else knownNet += paid - refunded;
          check(Number.isSafeInteger(knownNet), 'MONEY_OVERFLOW');
        }
        return { orders: records.length, missing, missingShare: records.length ? missing / records.length : null,
          currency: 'RUB', knownNet, net: missing ? null : knownNet };
      }
      return {
        LUNDA: sum([...state.orders.values()].map(o => o.money)),
        PADLHUB: sum([...state.bookings.values()].filter(b => b.paid > 0))
      };
    },
    vivaAllowed(operation) {
      return ['AUTHENTICATE', 'ACTIVE_SUBSCRIPTIONS'].includes(operation) ||
        (vivaTimeBlock === true && operation === 'BLOCK_TIME');
    }
  };
}
