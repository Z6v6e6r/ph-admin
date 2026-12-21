// Strict input boundary. A staff command never contains a recipient, login credential or provider payload.
const fields = {
  notes: 'id source ?item ?query ?offset ?includeQuotes',
  noteAdd: 'id source commandKey category visibility body pin ?ref',
  noteEdit: 'id source commandKey item version body pin',
  noteErase: 'id source commandKey item version',
  tasks: 'id source ?item ?offset ?includeQuotes',
  taskQueue: '?offset ?includeQuotes',
  taskAdd: 'id source commandKey category priority assignee due ?ref',
  taskAssign: 'id source commandKey item version assignee',
  taskMove: 'id source commandKey item version state reason',
  preferences: 'id source ?offset',
  preferenceEdit: 'id source commandKey version language address reason'
};
type Action = keyof typeof fields;
export type TeamCommand = { action: Action; id?: string; commandKey?: string; ref?: string; includeQuotes?: boolean };
export function isTeamAction(action: string): action is Action {
  return typeof action === 'string' && Object.prototype.hasOwnProperty.call(fields, action);
}

const id = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function validString(field: string, value: string, action: Action) {
  switch (field) {
    case 'id': case 'source': case 'commandKey': case 'item': return id.test(value);
    case 'query': case 'body':
      return value.trim().length > 0 && value.length <= 280 && /^[\p{L}\d .,!?()«»—–:-]+$/u.test(value) &&
        value.replace(/\D/g, '').length < 7 && !/(?:https?|www|парол|токен|паспорт|секрет|password|token)/iu.test(value);
    case 'due': case 'pin': return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
      Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
    case 'category': return ['PRICE', 'FOLLOW_UP', 'BOOKING', 'LEVEL', 'ACCESS'].includes(value);
    case 'ref': return /^Q-[0-9]{1,9}$/.test(value);
    case 'assignee': return /^[A-Z][A-Z0-9_-]{1,23}$/.test(value);
    case 'visibility': return ['TEAM', 'STATION'].includes(value);
    case 'state': return ['NEW', 'WORKING', 'WAITING', 'DONE', 'CANCELLED'].includes(value);
    case 'reason': return (action === 'preferenceEdit' ? ['CUSTOMER_REQUEST', 'CORRECTION'] :
      ['START', 'WAIT', 'RESUME', 'RESOLVED', 'DUPLICATE', 'WITHDRAWN', 'REOPEN']).includes(value);
    case 'language': return ['RU', 'EN'].includes(value);
    case 'address': return ['FORMAL', 'INFORMAL'].includes(value);
    default: return false;
  }
}
export function validTeamCommand(command: TeamCommand) {
  if (!isTeamAction(command.action)) return false;
  if (command.action === 'notes' && 'item' in command && 'query' in command) return false;
  const keys = fields[command.action].split(' ');
  return keys.every(k => k.startsWith('?') || Object.prototype.hasOwnProperty.call(command, k)) &&
    Object.entries(command).every(([k, v]) => {
      if (k === 'action') return true;
      if (!keys.includes(k) && !keys.includes('?' + k)) return false;
      if (k === 'includeQuotes') return v === true;
      if (k === 'pin' && v === null) return true;
      if (typeof v === 'number' && Number.isSafeInteger(v)) {
        if (k === 'priority') return v >= 1 && v <= 3;
        if (k === 'offset') return v >= 0 && v <= 100000;
        return k === 'version' && v >= (command.action === 'preferenceEdit' ? 0 : 1) && v <= 2147483646;
      }
      return typeof v === 'string' && validString(k, v, command.action);
    });
}

export function teamReader(action: Action) {
  if (action.startsWith('note')) return 'notes';
  if (action.startsWith('task')) return 'tasks';
  return 'preferences';
}
