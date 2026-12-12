import { ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { credentialFields, parseInn, readCompany, readConnection, readSlot } from './legal-entities.model';
import type { Credential, Envelope, LegalEntity, Slot } from './legal-entities.model';
import { LegalEntitiesRepository } from './legal-entities.repository';

function conflict() {
  return new ConflictException({
    code: 'LEGAL_ENTITY_CONFLICT',
    message: 'Юрлицо уже существует или его настройки изменились. Обновите карточку.'
  });
}

function encryptionUnavailable() {
  return new ServiceUnavailableException({
    code: 'LEGAL_ENTITY_CREDENTIAL_STORAGE_UNAVAILABLE',
    message: 'Безопасное хранилище реквизитов недоступно. Обратитесь к администратору.'
  });
}

function encrypt(value: string, inn: string, slot: Slot, field: Credential): Envelope {
  const encoded = process.env.LEGAL_ENTITIES_CREDENTIAL_KEY?.trim() ?? '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw encryptionUnavailable();
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw encryptionUnavailable();
  try {
    const keyId = createHash('sha256').update(key).digest('hex');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(JSON.stringify(['cup-legal-entities', 1, inn, slot, field])));
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return { version: 1, keyId, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
  } finally {
    key.fill(0);
  }
}

function publicEntity(entity: LegalEntity) {
  return {
    inn: entity._id, legalName: entity.legalName, kpp: entity.kpp, taxation: entity.taxation,
    vat: entity.vat, settlementUrl: entity.settlementUrl, ofdName: entity.ofdName, ofdContract: entity.ofdContract,
    revision: entity.revision, updatedAt: entity.updatedAt,
    connections: Object.fromEntries(Object.entries(entity.connections).map(([slot, connection]) => [
      slot,
      {
        account: connection.account, route: connection.route, cashboxAccount: connection.cashboxAccount,
        ofdName: connection.ofdName, ofdContract: connection.ofdContract, fiscalFormat: connection.fiscalFormat,
        savedCredentials: Object.keys(connection.credentials)
      }
    ]))
  };
}

@Injectable()
export class LegalEntitiesService {
  constructor(private readonly repository: LegalEntitiesRepository) {}

  async list() {
    return (await this.repository.list()).map(entity => ({ inn: entity._id, legalName: entity.legalName }));
  }

  async get(id: string) {
    return publicEntity(await this.find(parseInn(id)));
  }

  async create(body: unknown, actor: string) {
    const { inn, company } = readCompany(body);
    const entity: LegalEntity = { _id: inn, ...company, revision: 1, connections: {}, updatedAt: new Date(), updatedBy: actor };
    if (!await this.repository.insert(entity)) throw conflict();
    return publicEntity(entity);
  }

  async update(id: string, body: unknown, actor: string) {
    const { inn, company, revision } = readCompany(body, id);
    const existing = await this.find(inn);
    return this.save({ ...existing, ...company }, revision!, actor);
  }

  async updateConnection(id: string, bank: string, environment: string, body: unknown, actor: string) {
    const inn = parseInn(id);
    const slot = readSlot(bank, environment);
    const input = readConnection(body, slot);
    const existing = await this.find(inn);
    if (existing.revision !== input.revision) throw conflict();
    const previous = existing.connections[slot];
    const credentials: Partial<Record<Credential, Envelope>> = {};
    for (const field of credentialFields(slot, input.connection.route)) {
      const replacement = input.credentials[field];
      if (replacement !== undefined) {
        credentials[field] = encrypt(replacement, inn, slot, field);
        continue;
      }
      if (!previous || input.clear.includes(field) || previous.account !== input.connection.account) continue;
      if (field !== 'bankPassword' && (previous.route !== input.connection.route ||
          previous.cashboxAccount !== input.connection.cashboxAccount)) continue;
      if (previous.credentials[field]) credentials[field] = previous.credentials[field];
    }
    const entity = {
      ...existing,
      connections: { ...existing.connections, [slot]: { ...input.connection, credentials } }
    };
    return this.save(entity, input.revision, actor);
  }

  private async find(inn: string) {
    const entity = await this.repository.get(inn);
    if (!entity) throw new NotFoundException('Юрлицо не найдено.');
    return entity;
  }

  private async save(entity: LegalEntity, revision: number, actor: string) {
    if (entity.revision !== revision) throw conflict();
    const next = { ...entity, revision: revision + 1, updatedAt: new Date(), updatedBy: actor };
    if (!await this.repository.replace(next, revision)) throw conflict();
    return publicEntity(next);
  }
}
