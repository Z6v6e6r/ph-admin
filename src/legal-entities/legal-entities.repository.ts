import { Injectable, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { MongoClient, MongoServerError } from 'mongodb';
import { DEFAULT_DIALOGS_MONGODB_DB } from '../common/constants/dialogs-mongo.constants';
import type { LegalEntity } from './legal-entities.model';

export function persistenceUnavailable() {
  return new ServiceUnavailableException({
    code: 'LEGAL_ENTITY_STORAGE_UNAVAILABLE',
    message: 'Хранилище юрлиц временно недоступно.'
  });
}

@Injectable()
export class LegalEntitiesRepository implements OnModuleDestroy {
  private client?: MongoClient;

  async onModuleDestroy() {
    await this.client?.close();
  }

  private collection() {
    const uri = process.env.MONGODB_URI?.trim();
    if (!uri) throw persistenceUnavailable();
    this.client ??= new MongoClient(uri, { serverSelectionTimeoutMS: 5000, socketTimeoutMS: 10000, maxPoolSize: 5 });
    const db = (process.env.LEGAL_ENTITIES_MONGODB_DB ?? process.env.MONGODB_DB)?.trim() || DEFAULT_DIALOGS_MONGODB_DB;
    return this.client.db(db).collection<LegalEntity>('legal_entities', { writeConcern: { w: 'majority' } });
  }

  async list() {
    try {
      return await this.collection().find({}, { projection: { _id: 1, legalName: 1 } }).sort({ legalName: 1, _id: 1 }).toArray();
    } catch {
      throw persistenceUnavailable();
    }
  }

  async get(id: string) {
    try {
      return await this.collection().findOne({ _id: id });
    } catch {
      throw persistenceUnavailable();
    }
  }

  async insert(entity: LegalEntity) {
    try {
      await this.collection().insertOne(entity);
      return true;
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000) return false;
      throw persistenceUnavailable();
    }
  }

  async replace(entity: LegalEntity, revision: number) {
    try {
      const result = await this.collection().replaceOne({ _id: entity._id, revision }, entity);
      return result.matchedCount === 1;
    } catch {
      throw persistenceUnavailable();
    }
  }
}
