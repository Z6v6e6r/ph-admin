export const SCHEDULE_OCCURRENCE_TYPES = [
  'COURT_RENTAL',
  'OPEN_GAME',
  'PERSONAL_TRAINING',
  'GROUP_TRAINING',
  'TOURNAMENT',
  'TECHNICAL_CLOSURE'
] as const;

export type ScheduleOccurrenceType = (typeof SCHEDULE_OCCURRENCE_TYPES)[number];

export const SCHEDULE_PAYMENT_STATUSES = ['PAID', 'PARTIAL', 'UNPAID', 'FREE'] as const;

export type SchedulePaymentStatus = (typeof SCHEDULE_PAYMENT_STATUSES)[number];

export type ScheduleOccurrenceStatus = 'CONFIRMED' | 'CANCELLED';

export interface ScheduleResource {
  id: string;
  name: string;
  number: number;
}

export interface ScheduleStation {
  id: string;
  name: string;
}

export interface ScheduleOccurrence {
  id: string;
  stationId: string;
  date: string;
  courtId: string;
  startMinute: number;
  durationMinutes: number;
  type: ScheduleOccurrenceType;
  title: string;
  meta: string | null;
  status: ScheduleOccurrenceStatus;
  paymentStatus: SchedulePaymentStatus;
  capacity: number | null;
  participants: number;
  notes: string | null;
  cancellationReason: string | null;
  source: 'CUP';
  lundaSync?: 'PENDING' | 'SYNCED' | 'CONFLICT' | 'REVIEW';
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export type ScheduleIssueType = 'payment' | 'roster';

export interface ScheduleOccurrenceView extends ScheduleOccurrence {
  deskConflict?: boolean;
  vivaOverlap?: boolean;
  issue: string | null;
  issueType: ScheduleIssueType | null;
}

export interface ScheduleAttentionSummary {
  payment: number;
  roster: number;
}

export interface ScheduleDaySummary {
  date: string;
  loadPercent: number;
  occupiedMinutes: number;
  sellableMinutes: number;
  freeWindowCount: number;
  attentionCount: number;
  attention: ScheduleAttentionSummary;
  occurrenceCount: number;
}

export interface ScheduleDayView {
  stationId: string;
  stationName: string;
  stations: ScheduleStation[];
  date: string;
  timezone: 'Europe/Moscow';
  workday: { startMinute: number; endMinute: number; slotMinutes: number };
  resources: ScheduleResource[];
  occurrences: ScheduleOccurrenceView[];
  deskWindows?: import('./preblocked-desk').DeskWindow[];
  summary: ScheduleDaySummary;
  permissions: { read: boolean; write: boolean; cancel: boolean };
  serverTime: string;
  viva?: import('./viva-grid').VivaGrid;
  simulation?: ReturnType<import('./simulation/registry').SimulationRegistry['view']>;
  desk?: ReturnType<import('./review-desk').ReviewDesk['view']>;
  reviewIssues?: import('./schedule-review').ReviewIssue[];
  lunda?: {
    mode: 'observe' | 'mirror';
    available: boolean;
    intersections?: (import('./viva-grid').Interval & { source: 'CUP' | 'VIVA' })[];
    pending: number;
    review: number;
    busy: { technical?: boolean; courtId: string; startMinute: number; durationMinutes: number }[];
  };
}

export type ScheduleEventType = 'CREATED' | 'UPDATED' | 'MOVED' | 'CANCELLED';

export interface ScheduleEvent {
  id: string;
  occurrenceId: string;
  stationId: string;
  date: string;
  type: ScheduleEventType;
  actorId: string;
  at: string;
  summary: string;
  before: Partial<ScheduleOccurrence> | null;
  after: Partial<ScheduleOccurrence> | null;
}

export interface ScheduleIdempotencyRecord {
  actorId: string;
  key: string;
  requestHash: string;
  result: unknown;
  createdAt: string;
}

export interface ScheduleWriteInput {
  stationId: string;
  date: string;
  courtId: string;
  startMinute: number;
  durationMinutes: number;
  type: ScheduleOccurrenceType;
  title: string;
  meta?: string | null;
  paymentStatus?: SchedulePaymentStatus;
  capacity?: number | null;
  participants?: number;
  notes?: string | null;
}

export interface ScheduleUpdateInput {
  expectedVersion: number;
  date?: string;
  courtId?: string;
  startMinute?: number;
  durationMinutes?: number;
  type?: ScheduleOccurrenceType;
  title?: string;
  meta?: string | null;
  paymentStatus?: SchedulePaymentStatus;
  capacity?: number | null;
  participants?: number;
  notes?: string | null;
}

export interface ScheduleCancelInput {
  expectedVersion: number;
  reason?: string | null;
}
