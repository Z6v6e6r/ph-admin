import { BadRequestException } from '@nestjs/common';

export const providers = ['alfa', 'tbank'] as const;
export const environments = ['test', 'production'] as const;
export const routes = ['bank', 'direct', 'unconfigured'] as const;
export type Provider = typeof providers[number];
export type Environment = typeof environments[number];
export type FiscalRoute = typeof routes[number];
export type Slot = `${Provider}_${Environment}`;
export type Credential = 'bankPassword' | 'cashboxSecret' | 'clientCertificate' | 'clientKey' | 'signingKey';

export type Company = {
  legalName: string;
  kpp: string;
  taxation: string;
  vat: string;
  settlementUrl: string;
  ofdName: string;
  ofdContract: string;
};

export type Connection = {
  account: string;
  route: FiscalRoute;
  cashboxAccount: string;
  ofdName: string;
  ofdContract: string;
  fiscalFormat: string;
};

export type Envelope = { version: 1; keyId: string; iv: string; tag: string; ciphertext: string };
export type StoredConnection = Connection & { credentials: Partial<Record<Credential, Envelope>> };
export type LegalEntity = Company & {
  _id: string;
  revision: number;
  connections: Partial<Record<Slot, StoredConnection>>;
  updatedAt: Date;
  updatedBy: string;
};

export function invalid(message: string): never {
  throw new BadRequestException({ code: 'LEGAL_ENTITY_INVALID', message });
}

function fields(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key))) {
    invalid('Проверьте поля формы.');
  }
  return body as Record<string, unknown>;
}

function value(body: Record<string, unknown>, key: string, label: string, max: number, required = false): string {
  const raw = body[key] ?? '';
  if (typeof raw !== 'string' || raw.length > max || /[\x00-\x1f\x7f]/.test(raw) || (required && !raw.trim())) {
    invalid(`Проверьте поле «${label}».`);
  }
  return raw.trim();
}

export function parseInn(raw: unknown): string {
  if (typeof raw !== 'string' || !/^(?:\d{10}|\d{12})$/.test(raw) || /^0+$/.test(raw)) invalid('Укажите корректный ИНН.');
  const digits = [...raw].map(Number);
  const check = (weights: number[]) => weights.reduce((sum, weight, i) => sum + weight * digits[i], 0) % 11 % 10;
  if (digits.length === 10 ? check([2,4,10,3,5,9,4,6,8]) !== digits[9] :
    check([7,2,4,10,3,5,9,4,6,8]) !== digits[10] || check([3,7,2,4,10,3,5,9,4,6,8]) !== digits[11]) {
    invalid('Проверьте контрольные цифры ИНН.');
  }
  return raw;
}

function readRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) invalid('Обновите данные юрлица.');
  return raw;
}

export function readCompany(raw: unknown, id?: string): { inn: string; company: Company; revision?: number } {
  const body = fields(raw, [id ? 'revision' : 'inn', 'legalName', 'kpp', 'taxation', 'vat', 'settlementUrl', 'ofdName', 'ofdContract']);
  const inn = parseInn(id ?? body.inn);
  const legalName = value(body, 'legalName', 'Наименование', 240, true);
  const kpp = value(body, 'kpp', 'КПП', 9);
  if (kpp && (!/^\d{9}$/.test(kpp) || inn.length !== 10)) invalid('КПП должен содержать 9 цифр и указывается для организации.');
  const taxation = value(body, 'taxation', 'Система налогообложения', 80);
  const vat = value(body, 'vat', 'НДС', 40);
  const settlementUrl = value(body, 'settlementUrl', 'Адрес сайта расчётов', 400);
  if (settlementUrl) {
    let url: URL;
    try {
      url = new URL(settlementUrl);
    } catch {
      invalid('Укажите HTTPS-адрес сайта расчётов.');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      invalid('Укажите HTTPS-адрес сайта расчётов без параметров.');
    }
  }
  const ofdName = value(body, 'ofdName', 'Оператор фискальных данных', 160);
  const ofdContract = value(body, 'ofdContract', 'Договор с ОФД', 120);
  return {
    inn, revision: id ? readRevision(body.revision) : undefined,
    company: { legalName, kpp, taxation, vat, settlementUrl, ofdName, ofdContract }
  };
}

export function readSlot(bank: string, environment: string): Slot {
  if (!(providers as readonly string[]).includes(bank) ||
      !(environments as readonly string[]).includes(environment)) invalid('Выберите банк и контур.');
  return `${bank}_${environment}` as Slot;
}

export function credentialFields(slot: Slot, route: FiscalRoute): Credential[] {
  const keys: Credential[] = ['bankPassword'];
  if (route === 'direct') {
    if (slot.startsWith('alfa_')) keys.push('cashboxSecret');
    else keys.push('clientCertificate', 'clientKey', 'signingKey');
  }
  return keys;
}

export function readConnection(raw: unknown, slot: Slot) {
  const body = fields(raw, ['revision', 'account', 'route', 'cashboxAccount', 'ofdName', 'ofdContract', 'fiscalFormat', 'credentials', 'clearCredentials']);
  const revision = readRevision(body.revision);
  const route = body.route as FiscalRoute;
  if (!routes.includes(route)) invalid('Выберите способ фискализации.');
  const account = value(body, 'account', 'Идентификатор эквайринга', 120);
  if (account && slot.startsWith('tbank_') && (!/^[\w-]{1,64}$/.test(account) ||
      account.endsWith('DEMO') !== slot.endsWith('_test'))) {
    invalid('Ключ терминала Т‑Банка должен соответствовать выбранному контуру.');
  }
  const accountAllowed = route === 'direct' || (route === 'bank' && slot.startsWith('tbank_'));
  const cashboxAccount = value(body, 'cashboxAccount', 'Идентификатор кассы', 120);
  if (cashboxAccount && !accountAllowed) invalid('Для выбранного способа идентификатор кассы задаётся в банке.');
  const ofdName = value(body, 'ofdName', 'Оператор фискальных данных', 160);
  const ofdContract = value(body, 'ofdContract', 'Договор с ОФД', 120);
  const fiscalFormat = value(body, 'fiscalFormat', 'ФФД', 8);
  if (!['', '1.05', '1.1', '1.2'].includes(fiscalFormat) ||
      (route === 'bank' && slot.startsWith('alfa_') && fiscalFormat && fiscalFormat !== '1.2')) {
    invalid('Проверьте версию ФФД для выбранного подключения.');
  }
  const allowed = credentialFields(slot, route);
  const input = fields(body.credentials ?? {}, allowed);
  const credentials: Partial<Record<Credential, string>> = {};
  for (const key of allowed) {
    const secret = input[key];
    if (secret === undefined) continue;
    const pem = key === 'clientCertificate' || key === 'clientKey' || key === 'signingKey';
    if (typeof secret !== 'string' || !secret.trim() || secret.length > (pem ? 16384 : 1024) ||
        (pem ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(secret) : /[\x00-\x1f\x7f]/.test(secret))) {
      invalid('Проверьте формат реквизитов доступа.');
    }
    if (key === 'bankPassword' && !account) invalid('Укажите идентификатор эквайринга.');
    if (key !== 'bankPassword' && !cashboxAccount) invalid('Укажите идентификатор кассы.');
    credentials[key] = secret;
  }
  const clear = body.clearCredentials ?? [];
  if (!Array.isArray(clear) || clear.length > allowed.length || clear.some(key => !allowed.includes(key) || credentials[key as Credential] !== undefined)) {
    invalid('Проверьте список удаляемых реквизитов.');
  }
  return {
    revision, credentials, clear: clear as Credential[],
    connection: { account, route, cashboxAccount, ofdName, ofdContract, fiscalFormat }
  };
}
