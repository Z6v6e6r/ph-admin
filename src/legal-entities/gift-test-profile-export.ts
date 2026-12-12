import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import type { Credential, Envelope, LegalEntity, Provider, Slot } from './legal-entities.model';

function openSecret(envelope: Envelope | undefined, key: Buffer, inn: string, slot: Slot, field: Credential) {
  if (!envelope || envelope.version !== 1 || envelope.keyId !== createHash('sha256').update(key).digest('hex')) {
    throw new Error('Проверьте наличие реквизитов профиля и ключ шифрования ЦУП.');
  }
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
    cipher.setAAD(Buffer.from(JSON.stringify(['cup-legal-entities', 1, inn, slot, field])));
    cipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    return Buffer.concat([cipher.update(Buffer.from(envelope.ciphertext, 'base64')), cipher.final()]).toString('utf8');
  } catch {
    throw new Error('Проверка целостности секретов профиля не прошла.');
  }
}

export function giftTestProfile(
  entity: LegalEntity, bank: Provider, route: 'bank' | 'direct', key: Buffer
) {
  const slot = `${bank}_test` as const;
  const connection = entity.connections[slot];
  if (key.length !== 32 || !connection?.account || connection.route !== route ||
      !entity.legalName.trim() || Array.from(entity.legalName.trim()).length > 200 ||
      connection.fiscalFormat !== '1.2' || entity.taxation !== 'usn_income' || entity.vat !== 'none') {
    throw new Error('Нужен заполненный профиль выбранной тестовой схемы с ФФД 1.2, УСН «Доходы» и без НДС.');
  }
  if (bank === 'tbank' && !/^[\w-]{1,60}DEMO$/.test(connection.account)) {
    throw new Error('Для Т‑Банка разрешён только DEMO-терминал.');
  }
  if ((bank === 'tbank' || route === 'direct') && (!connection.cashboxAccount || (bank === 'tbank' && connection.cashboxAccount.length > 32))) {
    throw new Error('Заполните идентификатор тестовой кассы.');
  }
  const read = (field: Credential) => openSecret(connection.credentials[field], key, entity._id, slot, field);
  return {
    id: randomUUID(),
    revision: entity.revision,
    bank, route, environment: 'test' as const,
    inn: entity._id, seller: entity.legalName,
    account: connection.account,
    cashboxAccount: connection.cashboxAccount,
    bankPassword: read('bankPassword'),
    ...(route === 'direct' && (bank === 'alfa'
      ? { cashboxSecret: read('cashboxSecret') }
      : { clientCertificate: read('clientCertificate'), clientKey: read('clientKey'), signingKey: read('signingKey') }))
  };
}
