import { encodeCursor } from './cursor.js';
import {
  AdmissionRejectedError,
  AlreadyExistsError,
  ConflictError,
  DocumentNotFoundError,
  InconsistentStateError,
  NotFoundError,
  PartialFailureError,
  PersistenceError,
} from './errors.js';
import {
  isRevisionedIndexStore,
  isVersionedDocumentStore,
  key,
  positive,
  StoredDocument,
} from './model.js';
import type {
  DocumentKey,
  DocumentStore,
  IndexEntry,
  IndexQuery,
  IndexStore,
  Page,
  PutCondition,
  RevisionedIndexStore,
  VersionedDocument,
  VersionedDocumentStore,
} from './model.js';
import { nextRevision } from '../storage/revision.js';
import type { DocumentCodec } from './codec.js';
import type { CollectionSchema } from './schema.js';
import { Query } from './query.js';

export interface CollectionOptions {
  readonly hydrationConcurrency?: number;
  readonly maxConcurrentOperations?: number;
}

export const ReindexResult = Object.freeze({
  REINDEXED: 'REINDEXED',
  REMOVED: 'REMOVED',
  NOOP: 'NOOP',
} as const);
export type ReindexResult = (typeof ReindexResult)[keyof typeof ReindexResult];
export interface PutOptions {
  /** Write only if the stored object still has this version. */
  readonly ifVersion: string;
}
export interface UpdateOptions {
  /** Total read-mutate-write attempts. Default 5. */
  readonly maxAttempts?: number;
}
const REINDEX_ATTEMPTS = 5;

async function mapBounded<A, B>(
  items: readonly A[],
  concurrency: number,
  map: (value: A) => Promise<B>,
): Promise<B[]> {
  const output = new Array<B>(items.length);
  let next = 0;
  let failed = false;
  let failure: unknown;
  await Promise.all(
    Array.from({ length: Math.min(items.length, concurrency) }, async () => {
      while (!failed && next < items.length) {
        const index = next++;
        try {
          output[index] = await map(items[index]!);
        } catch (cause) {
          if (!failed) {
            failed = true;
            failure = cause;
          }
        }
      }
    }),
  );
  // Drain in-flight reads before releasing the admission slot.
  if (failed) throw failure;
  return output;
}

export class R2D1Collection<T extends object> {
  readonly #concurrency: number;
  readonly #maxOperations: number;
  readonly #revisioned: boolean;
  #active = 0;
  constructor(
    readonly schema: CollectionSchema<T>,
    private readonly documents: DocumentStore,
    private readonly indexes: IndexStore,
    private readonly codec: DocumentCodec<T>,
    options: CollectionOptions = {},
  ) {
    this.#concurrency = positive(options.hydrationConcurrency ?? 16, 'hydrationConcurrency');
    this.#maxOperations =
      options.maxConcurrentOperations === undefined
        ? Infinity
        : positive(options.maxConcurrentOperations, 'maxConcurrentOperations');
    this.#revisioned = schema.metadata.revisions === true;
    if (
      this.#revisioned &&
      !(isVersionedDocumentStore(documents) && isRevisionedIndexStore(indexes))
    )
      throw new TypeError(
        'revisions require a versioned document store and a revisioned index store',
      );
  }
  put(document: T): Promise<void>;
  put(document: T, options: PutOptions): Promise<{ readonly version: string }>;
  async put(document: T, options?: PutOptions): Promise<void | { readonly version: string }> {
    return this.run(async () => {
      const entry = this.schema.entry(document);
      const stored = this.serialize(document);
      if (options !== undefined) {
        const ifVersion = options.ifVersion;
        let readRev = 0n;
        if (this.#revisioned) {
          // The revision only orders index writes, so the head read need not be atomic.
          const head = await this.versioned().head(entry.documentKey);
          if (!head) throw this.notFound(entry.documentKey);
          if (head.version !== ifVersion) throw this.conflict(entry.documentKey);
          readRev = head.rev;
        }
        return this.writeConditional(entry, stored, { ifVersion }, readRev);
      }
      if (this.#revisioned) {
        const rev = nextRevision(0n);
        await this.versioned().putRevision(entry.documentKey, stored, rev);
        await this.writeIndex(entry, rev);
        return;
      }
      await this.documents.put(entry.documentKey, stored);
      await this.writeIndex(entry, undefined);
    });
  }
  /** Reads the document with its version, or resolves `undefined` when it is absent. */
  async getVersioned(
    id: string,
  ): Promise<{ readonly document: T; readonly version: string } | undefined> {
    return this.run(async () => {
      const versioned = await this.readVersioned(key(this.schema.metadata.collection, id));
      if (!versioned) return undefined;
      return { document: this.deserialize(versioned.document), version: versioned.version };
    });
  }
  /** Writes only if no document has this key. The check and the write are one atomic R2 request. */
  async create(document: T): Promise<{ readonly version: string }> {
    return this.run(async () => {
      const entry = this.schema.entry(document);
      return this.writeConditional(entry, this.serialize(document), { ifAbsent: true }, 0n);
    });
  }
  /**
   * Reads, calls `mutate` and writes with the version it read. A lost race is retried with fresh
   * data. `mutate` can throw to abort. A thrown error is not retried and writes nothing.
   */
  async update(
    id: string,
    mutate: (current: T) => T | Promise<T>,
    options: UpdateOptions = {},
  ): Promise<{ readonly document: T; readonly version: string }> {
    const maxAttempts = positive(options.maxAttempts ?? 5, 'maxAttempts');
    if (typeof mutate !== 'function') throw new TypeError('mutate must be a function');
    return this.run(async () => {
      const documentKey = key(this.schema.metadata.collection, id);
      for (let attempt = 1; ; attempt++) {
        const current = await this.readVersioned(documentKey);
        if (!current) throw this.notFound(documentKey);
        const next = await mutate(this.deserialize(current.document));
        const entry = this.schema.entry(next);
        if (entry.documentKey.id !== documentKey.id)
          throw new TypeError('mutate must not change the document id');
        try {
          const { version } = await this.writeConditional(
            entry,
            this.serialize(next),
            { ifVersion: current.version },
            current.rev,
          );
          return { document: next, version };
        } catch (cause) {
          // Retry only a lost race. A committed write with a failed index is never retried.
          if (cause instanceof ConflictError && attempt < maxAttempts) continue;
          throw cause;
        }
      }
    });
  }
  /**
   * Repairs the index row of one document from the authoritative object. It is safe to run beside
   * normal writes: it re-reads the object and repeats if the object changed during the repair.
   */
  async reindex(id: string): Promise<ReindexResult> {
    return this.run(async () => {
      const documentKey = key(this.schema.metadata.collection, id);
      for (let attempt = 0; attempt < REINDEX_ATTEMPTS; attempt++) {
        const state = await this.readState(documentKey);
        let result: ReindexResult;
        if (state) {
          const entry = this.schema.entry(this.deserialize(state.document));
          if (entry.documentKey.id !== documentKey.id)
            throw new InconsistentStateError(
              'Document key does not match its content',
              documentKey,
            );
          result = (await this.applyEntry(entry, state.rev))
            ? ReindexResult.REINDEXED
            : ReindexResult.NOOP;
        } else {
          result = (await this.removeRow(documentKey)) ? ReindexResult.REMOVED : ReindexResult.NOOP;
        }
        if (await this.unchanged(documentKey, state?.version)) return result;
      }
      throw new PersistenceError('Document changed during every reindex attempt');
    });
  }
  async get(id: string): Promise<T | undefined> {
    return this.run(async () => {
      let stored: StoredDocument;
      try {
        stored = await this.documents.get(key(this.schema.metadata.collection, id));
      } catch (cause) {
        if (cause instanceof DocumentNotFoundError) return undefined;
        throw cause;
      }
      return this.deserialize(stored);
    });
  }
  async delete(id: string): Promise<void> {
    return this.run(async () => {
      const documentKey = key(this.schema.metadata.collection, id);
      await this.documents.delete(documentKey);
      try {
        await this.indexes.delete(documentKey);
      } catch (cause) {
        throw new PartialFailureError(
          'Document delete succeeded but index cleanup failed',
          documentKey,
          cause,
          { step: 'index-delete' },
        );
      }
    });
  }
  query(): Query<T> {
    return new Query(this.schema, (query) => this.fetch(query));
  }
  async rebuildIndex(): Promise<void> {
    return this.run(async () => {
      const prepare = async (
        cursor?: string,
      ): Promise<{ entries: { entry: IndexEntry; rev: bigint }[]; nextCursor?: string }> => {
        const page = await this.documents.list(this.schema.metadata.collection, cursor, 100);
        if (page.documentKeys.length > 100)
          throw new PersistenceError('Document listing exceeded page limit');
        const entries = await mapBounded(
          page.documentKeys,
          this.#concurrency,
          async (documentKey) => {
            this.validateKey(documentKey);
            const { value, rev } = await this.hydrateWithRevision(documentKey);
            const entry = this.schema.entry(value);
            if (entry.documentKey.id !== documentKey.id)
              throw new InconsistentStateError(
                'Document key does not match its content',
                documentKey,
              );
            return { entry, rev };
          },
        );
        return {
          entries,
          ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
        };
      };
      let page = await prepare();
      await this.indexes.clear(this.schema.metadata.collection);
      let cursor: string | undefined;
      while (true) {
        for (const { entry, rev } of page.entries) await this.applyEntry(entry, rev);
        if (page.nextCursor === undefined) break;
        if (!page.nextCursor || page.nextCursor === cursor)
          throw new PersistenceError('Document listing did not advance');
        cursor = page.nextCursor;
        page = await prepare(cursor);
      }
    });
  }
  private async fetch(query: IndexQuery): Promise<Page<T>> {
    return this.run(async () => {
      const page = await this.indexes.query(query);
      if (page.documentKeys.length > query.limit)
        throw new PersistenceError('Index exceeded page limit');
      const items = await mapBounded(page.documentKeys, this.#concurrency, (documentKey) => {
        this.validateKey(documentKey);
        return this.hydrate(documentKey);
      });
      if (page.nextCursor) this.validateKey(page.nextCursor.lastDocumentKey);
      return Object.freeze({
        items: Object.freeze(items),
        ...(page.nextCursor ? { nextCursor: encodeCursor(page.nextCursor) } : {}),
      });
    });
  }
  private versioned(): VersionedDocumentStore {
    if (!isVersionedDocumentStore(this.documents))
      throw new TypeError('document store does not support versioned or conditional writes');
    return this.documents;
  }
  private revisionedIndex(): RevisionedIndexStore {
    if (!isRevisionedIndexStore(this.indexes))
      throw new TypeError('index store does not support revisions');
    return this.indexes;
  }
  private serialize(document: T): StoredDocument {
    const stored = this.codec.serialize(document);
    if (!(stored instanceof StoredDocument))
      throw new TypeError('codec must return StoredDocument');
    return stored;
  }
  private notFound(documentKey: DocumentKey): NotFoundError {
    return new NotFoundError(
      `Document not found: ${documentKey.collection}/${documentKey.id}`,
      documentKey,
    );
  }
  private conflict(documentKey: DocumentKey): ConflictError {
    return new ConflictError(
      `Document version changed: ${documentKey.collection}/${documentKey.id}`,
      documentKey,
    );
  }
  /** The conditional write is atomic. The index is touched only after it wins. */
  private async writeConditional(
    entry: IndexEntry,
    stored: StoredDocument,
    condition: PutCondition,
    readRev: bigint,
  ): Promise<{ readonly version: string }> {
    const rev = nextRevision(readRev);
    const result = await this.versioned().putConditional(entry.documentKey, stored, condition, rev);
    if (!result.written) {
      if ('ifAbsent' in condition)
        throw new AlreadyExistsError(
          `Document already exists: ${entry.documentKey.collection}/${entry.documentKey.id}`,
          entry.documentKey,
        );
      // R2 reports a failed condition the same way for a changed and for an absent object.
      const head = await this.versioned().head(entry.documentKey);
      throw head ? this.conflict(entry.documentKey) : this.notFound(entry.documentKey);
    }
    await this.writeIndex(entry, rev);
    return { version: result.version };
  }
  private async writeIndex(entry: IndexEntry, rev: bigint | undefined): Promise<void> {
    try {
      if (this.#revisioned) await this.revisionedIndex().upsertRevision(entry, rev ?? 0n);
      else await this.indexes.upsert(entry);
    } catch (cause) {
      throw new PartialFailureError(
        'Document write succeeded but index upsert failed',
        entry.documentKey,
        cause,
        rev === undefined ? { step: 'index-upsert' } : { step: 'index-upsert', rev },
      );
    }
  }
  private async readVersioned(documentKey: DocumentKey): Promise<VersionedDocument | undefined> {
    try {
      return await this.versioned().getVersioned(documentKey);
    } catch (cause) {
      if (cause instanceof DocumentNotFoundError) return undefined;
      throw cause;
    }
  }
  private async readState(
    documentKey: DocumentKey,
  ): Promise<{ document: StoredDocument; version?: string; rev: bigint } | undefined> {
    if (isVersionedDocumentStore(this.documents)) return this.readVersioned(documentKey);
    try {
      return { document: await this.documents.get(documentKey), rev: 0n };
    } catch (cause) {
      if (cause instanceof DocumentNotFoundError) return undefined;
      throw cause;
    }
  }
  /** Without a versioned store the change check is not possible. The repair is then final. */
  private async unchanged(documentKey: DocumentKey, version: string | undefined): Promise<boolean> {
    if (!isVersionedDocumentStore(this.documents)) return true;
    const head = await this.documents.head(documentKey);
    return head?.version === version;
  }
  private async applyEntry(entry: IndexEntry, rev: bigint): Promise<boolean> {
    if (this.#revisioned) return this.revisionedIndex().upsertRevision(entry, rev);
    await this.indexes.upsert(entry);
    return true;
  }
  private async removeRow(documentKey: DocumentKey): Promise<boolean> {
    if (isRevisionedIndexStore(this.indexes)) return this.indexes.deleteRow(documentKey);
    await this.indexes.delete(documentKey);
    return true;
  }
  private async hydrateWithRevision(documentKey: DocumentKey): Promise<{ value: T; rev: bigint }> {
    if (!this.#revisioned) return { value: await this.hydrate(documentKey), rev: 0n };
    const versioned = await this.readVersioned(documentKey);
    if (!versioned)
      throw new InconsistentStateError(
        'Index or listing references a missing document',
        documentKey,
      );
    return { value: this.deserialize(versioned.document), rev: versioned.rev };
  }
  private validateKey(documentKey: DocumentKey): void {
    key(documentKey.collection, documentKey.id);
    if (documentKey.collection !== this.schema.metadata.collection)
      throw new PersistenceError('Storage returned a key outside the collection');
  }
  private async hydrate(documentKey: DocumentKey): Promise<T> {
    let stored: StoredDocument;
    try {
      stored = await this.documents.get(documentKey);
    } catch (cause) {
      if (cause instanceof DocumentNotFoundError)
        throw new InconsistentStateError(
          'Index or listing references a missing document',
          documentKey,
          cause,
        );
      throw cause;
    }
    return this.deserialize(stored);
  }
  private deserialize(stored: StoredDocument): T {
    const value = this.codec.deserialize(stored);
    if (value === null || value === undefined) throw new TypeError('codec returned no document');
    return value;
  }
  private async run<R>(operation: () => Promise<R>): Promise<R> {
    if (this.#active >= this.#maxOperations)
      throw new AdmissionRejectedError('Collection operation limit reached');
    this.#active++;
    try {
      return await operation();
    } finally {
      this.#active--;
    }
  }
}

export class R2D1 {
  constructor(
    private readonly documents: DocumentStore,
    private readonly indexes: IndexStore,
  ) {}
  async collection<T extends object>(
    schema: CollectionSchema<T>,
    codec: DocumentCodec<T>,
    options?: CollectionOptions,
  ): Promise<R2D1Collection<T>> {
    if (!schema || !codec) throw new TypeError('schema and codec are required');
    // Validate options before any schema I/O.
    const collection = new R2D1Collection(schema, this.documents, this.indexes, codec, options);
    await this.indexes.initialize(schema.metadata);
    return collection;
  }
}
