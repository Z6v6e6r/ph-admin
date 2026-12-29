import { createHash } from 'node:crypto';
import { check, DeskError, DeskScope, DeskSnapshot, DeskTarget, Facts, deskDetail, grant, readShift,
  target, uuid, version } from './shift';

type Command = Facts & { expectedVersion: number } &
  ({ reason: 'initial' } | { reason: 'correction'; correctionEvidenceId: string });
export interface DeskDispatch extends DeskTarget {
  operationId: 'recordGameSaleAttendance';
  orderId: string;
  body: Command;
  idempotencyKey: string;
  correlationId: string;
  fingerprint: string;
}

export interface DeskPort {
  // C08 binds a verified session and gathers one complete LK2 shift. No IO in this module.
  load(target: DeskTarget): Promise<DeskSnapshot>;
  lookup?(target: DeskTarget, key: string): Promise<{ fingerprint: string } | null>;
  // The trusted host forwards only orderId, body and idempotencyKey to the L01 attendance SDK.
  // LK2 must check grants, evidence and expectedVersion atomically with the command receipt.
  record?(dispatch: DeskDispatch): Promise<unknown>;
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,127}$/;
function parse(raw: unknown) {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'DESK_INVALID');
  const body = raw as Record<string, unknown>;
  const { orderId, expectedVersion, action, correctionEvidenceId } = body;
  const keys = ['orderId', 'expectedVersion', 'action'];
  if (action === 'correct') keys.push('correctionEvidenceId');
  check(uuid(orderId) && version(expectedVersion) && (action === 'present' || action === 'absent' ||
    action === 'complete' || (action === 'correct' && uuid(correctionEvidenceId))) &&
    keys.length === Object.keys(body).length && keys.every(k => Object.prototype.hasOwnProperty.call(body, k)), 'DESK_INVALID');
  return { orderId, expectedVersion, action, correctionEvidenceId: action === 'correct' ? correctionEvidenceId : undefined } as const;
}

export class PilotDeskService {
  constructor(private readonly port: DeskPort) {}

  private async snapshot(scope: DeskScope): Promise<DeskSnapshot> {
    const subject = target(scope);
    try {
      return await this.port.load(subject);
    } catch {
      throw new DeskError('DESK_INCOMPLETE');
    }
  }

  async list(scope: DeskScope) {
    return readShift(scope, await this.snapshot(scope));
  }

  async order(scope: DeskScope, orderId: string) {
    check(uuid(orderId), 'DESK_INVALID');
    return deskDetail(scope, await this.snapshot(scope), orderId,
      typeof this.port.record === 'function' && typeof this.port.lookup === 'function');
  }

  // Open the existing owner's case. No assignment, payment or refund is inferred from this link.
  async handoff(scope: DeskScope, orderId: string, differenceId: string) {
    check(uuid(orderId) && uuid(differenceId), 'DESK_INVALID');
    const shift = await this.list(scope);
    const task = shift.orders.find(r => r.orderId === orderId)?.differences.find(d => d.differenceId === differenceId);
    check(task, 'DESK_FORBIDDEN');
    return { stationId: shift.stationId, day: shift.day, orderId, differenceId, destination: task.assigneeRole };
  }

  async submit(scope: DeskScope, raw: unknown, idempotencyKey: string, correlationId: string) {
    const subject = target(scope);
    const { orderId, action, expectedVersion, correctionEvidenceId } = parse(raw);
    check(grant(scope, 'game_sales.attendance.write') &&
      (action !== 'correct' || (Array.isArray(scope.correctionStationIds) &&
        scope.correctionStationIds.includes(subject.stationId))), 'DESK_FORBIDDEN');
    check(typeof idempotencyKey === 'string' && identifier.test(idempotencyKey) &&
      typeof correlationId === 'string' && identifier.test(correlationId), 'DESK_INVALID');
    check(typeof this.port.record === 'function' && typeof this.port.lookup === 'function');
    const fingerprint = createHash('sha256').update(JSON.stringify([
      'recordGameSaleAttendance', subject, orderId, expectedVersion, action, correctionEvidenceId
    ])).digest('hex');
    const data = await this.snapshot(scope);
    let prior;
    try {
      prior = await this.port.lookup(subject, idempotencyKey);
    } catch {
      throw new DeskError('DESK_UNKNOWN');
    }
    const row = deskDetail(scope, data, orderId, true);
    check(row.history !== null);
    if (prior !== null) {
      check(prior && prior.fingerprint === fingerprint, 'IDEMPOTENCY_KEY_REUSED');
      return { replayed: true, reviewCredit: action === 'correct' };
    }
    check(row.version === expectedVersion && expectedVersion < 2147483647, 'DESK_CONFLICT');
    let body: Command;
    if (action === 'correct') {
      const evidence = row.corrections.find(c => c.evidenceId === correctionEvidenceId);
      check(evidence, 'DESK_FORBIDDEN');
      body = { expectedVersion, reason: 'correction', correctionEvidenceId: evidence.evidenceId,
        attendanceStatus: evidence.attendanceStatus, serviceStatus: evidence.serviceStatus };
    } else if (action === 'complete') {
      check(row.canComplete && row.attendanceStatus, 'DESK_CONFLICT');
      body = { expectedVersion, reason: 'initial', attendanceStatus: row.attendanceStatus, serviceStatus: 'provided' };
    } else {
      check(row.canMark && (row.serviceStatus === 'provided' || row.serviceStatus === 'not_provided'), 'DESK_CONFLICT');
      body = { expectedVersion, reason: 'initial', attendanceStatus: action, serviceStatus: row.serviceStatus };
    }
    let reply: unknown;
    try {
      reply = await this.port.record({ ...subject, orderId, operationId: 'recordGameSaleAttendance', body,
        idempotencyKey, correlationId, fingerprint });
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 409) throw new DeskError('DESK_CONFLICT');
      if (status === 401 || status === 403) throw new DeskError('DESK_FORBIDDEN');
      throw new DeskError('DESK_UNKNOWN');
    }
    const receipt = reply as Record<string, unknown> | null;
    const booking = data.orders.find(o => o.orderId === orderId)!;
    check(receipt && receipt.bookingId === booking.bookingId && receipt.version === expectedVersion + 1 &&
      receipt.attendanceStatus === body.attendanceStatus && receipt.serviceStatus === body.serviceStatus &&
      Object.keys(receipt).length === 4, 'DESK_UNKNOWN');
    return { replayed: false, reviewCredit: action === 'correct' };
  }
}
