type Spec = {
  kind: 'FAILURE' | 'UNFULFILLED' | 'EXPIRY'; name: string; assignee: string;
  from: string; until: string; delay: number; daily: number;
  minutes?: number; threshold?: number; days?: number
};
type Revision = { rule: string; version: number; commandKey: string };
export type AutomationCommand =
  | { action: 'automationList'; rule?:string }
  | { action: 'automationPreview'; spec: Spec; at?: string }
  | ({ action: 'automationSave'; spec: Spec } & Revision)
  | ({ action: 'automationState'; change: 'PUBLISH'|'PAUSE'|'RESUME'|'ARCHIVE' } & Revision)
  | ({ action: 'automationRun' } & Revision)
  | { action: 'automationPauseAll'; commandKey: string };

const uuid = (v: string) => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const time = (v: string) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const range = (n: unknown, from: number, to: number) => typeof n === 'number' && Number.isInteger(n) && n >= from && n <= to;
function validSpec(s: Spec) {
  if (!s || typeof s !== 'object' || typeof s.name !== 'string' || !/^[\p{L}][\p{L} _-]{2,47}$/u.test(s.name) ||
      typeof s.assignee !== 'string' || !/^[A-Z][A-Z0-9_-]{1,23}$/.test(s.assignee) ||
      !time(s.from) || !time(s.until) || s.until <= s.from || Date.parse(s.until) - Date.parse(s.from) > 366*86400000 ||
      !range(s.delay, s.kind === 'UNFULFILLED' ? 5 : 0, 1440) || !range(s.daily,1,100)) return false;
  const extra = Object.keys(s).filter(k => !['kind','name','assignee','from','until','delay','daily'].includes(k)).sort().join(',');
  switch (s.kind) {
    case 'FAILURE': return extra === 'minutes,threshold' && range(s.minutes,1,60) && range(s.threshold,2,10);
    case 'EXPIRY': return extra === 'days' && range(s.days,1,60);
    case 'UNFULFILLED': return extra === '';
    default: return false;
  }
}
export function validAutomation(c: AutomationCommand) {
  const keys = Object.keys(c).sort().join(',');
  if (c.action === 'automationList') return keys === 'action' || (keys === 'action,rule' && uuid(c.rule!));
  if (c.action === 'automationPreview') return validSpec(c.spec) && (keys === 'action,spec' ||
    (keys === 'action,at,spec' && time(c.at!)));
  if (!uuid(c.commandKey)) return false;
  if (c.action === 'automationPauseAll') return keys === 'action,commandKey';
  if (!uuid(c.rule) || !range(c.version,c.action === 'automationSave' ? 0 : 1,2147483646)) return false;
  if (c.action === 'automationRun') return keys === 'action,commandKey,rule,version';
  if (c.action === 'automationState') return keys === 'action,change,commandKey,rule,version' &&
    ['PUBLISH','PAUSE','RESUME','ARCHIVE'].includes(c.change);
  return c.action === 'automationSave' && keys === 'action,commandKey,rule,spec,version' && validSpec(c.spec);
}
