import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DocumentNotFoundError, StoredDocument, defineSchema } from '../dist/index.js';
import { D1IndexStore } from '../dist/storage/d1.js';

export const schema = defineSchema({
  collection: 'users',
  id: 'id',
  indexes: { country: 'string', rank: 'long', score: 'double', active: 'boolean' },
});
export const user = (id = 'a', rank = 7n) => ({
  id,
  country: 'NZ',
  rank,
  score: 1.25,
  active: true,
  payload: 'hello',
});
export const codec = {
  serialize(document) {
    return new StoredDocument(
      new TextEncoder().encode(
        JSON.stringify(document, (_, value) =>
          typeof value === 'bigint' ? { $long: value.toString() } : value,
        ),
      ),
    );
  },
  deserialize(document) {
    return JSON.parse(new TextDecoder().decode(document.content()), (_, value) =>
      value && typeof value === 'object' && '$long' in value ? BigInt(value.$long) : value,
    );
  },
};
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
export class MemoryDocuments {
  data = new Map();
  events = [];
  async put(key, document) {
    this.events.push('put');
    this.data.set(`${key.collection}/${key.id}`, new StoredDocument(document.content()));
  }
  async get(key) {
    this.events.push(`get:${key.id}`);
    const value = this.data.get(`${key.collection}/${key.id}`);
    if (!value) throw new DocumentNotFoundError(key);
    return new StoredDocument(value.content());
  }
  async delete(key) {
    this.events.push('delete');
    this.data.delete(`${key.collection}/${key.id}`);
  }
  async list(collection, cursor, limit) {
    this.events.push('list');
    const keys = [...this.data.keys()]
      .filter((k) => k.startsWith(collection + '/'))
      .sort()
      .map((k) => ({ collection, id: k.slice(collection.length + 1) }));
    const offset = Number(cursor ?? 0);
    return {
      documentKeys: keys.slice(offset, offset + limit),
      ...(keys.length > offset + limit ? { nextCursor: String(offset + limit) } : {}),
    };
  }
}
export function sqlite() {
  const db = new DatabaseSync(':memory:');
  const statements = [];
  const transport = {
    async execute(statement) {
      statements.push(statement);
      return { rows: db.prepare(statement.sql).all(...statement.params) };
    },
  };
  return { db, statements, transport, indexes: new D1IndexStore(transport) };
}

/**
 * Fake R2 store with etag (MD5 of the content, as R2 does) and revision metadata.
 * The condition check and the write run in one synchronous block, like R2's atomic write.
 * A plain `put` drops the revision, as an R2 `put` without custom metadata does.
 */
export class VersionedMemoryDocuments extends MemoryDocuments {
  revs = new Map();
  conditionalCalls = 0;
  /** Optional async hook that runs before each conditional write to force interleavings. */
  beforeConditional;
  static etag(document) {
    return createHash('md5').update(document.content()).digest('hex');
  }
  #name(key) {
    return `${key.collection}/${key.id}`;
  }
  async put(key, document) {
    await super.put(key, document);
    this.revs.delete(this.#name(key));
  }
  async getVersioned(key) {
    const document = await this.get(key);
    return {
      document,
      version: VersionedMemoryDocuments.etag(document),
      rev: this.revs.get(this.#name(key)) ?? 0n,
    };
  }
  async head(key) {
    const document = this.data.get(this.#name(key));
    if (!document) return undefined;
    return {
      version: VersionedMemoryDocuments.etag(document),
      rev: this.revs.get(this.#name(key)) ?? 0n,
    };
  }
  async putConditional(key, document, condition, rev) {
    this.conditionalCalls++;
    await (this.beforeConditional?.(key, condition) ?? Promise.resolve());
    const name = this.#name(key);
    const current = this.data.get(name);
    const passes =
      'ifAbsent' in condition
        ? current === undefined
        : current !== undefined && VersionedMemoryDocuments.etag(current) === condition.ifVersion;
    if (!passes) return { written: false };
    this.data.set(name, new StoredDocument(document.content()));
    this.revs.set(name, rev);
    return { written: true, version: VersionedMemoryDocuments.etag(document) };
  }
  async putRevision(key, document, rev) {
    await super.put(key, document);
    this.revs.set(this.#name(key), rev);
    return { version: VersionedMemoryDocuments.etag(document) };
  }
}
