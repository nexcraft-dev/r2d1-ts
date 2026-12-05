export interface DocumentKey {
  readonly collection: string;
  readonly id: string;
}
export type IndexType = 'string' | 'long' | 'double' | 'boolean';
export type IndexValue =
  | { readonly type: 'string'; readonly value: string }
  | { readonly type: 'long'; readonly value: bigint }
  | { readonly type: 'double'; readonly value: number }
  | { readonly type: 'boolean'; readonly value: boolean }
  | { readonly type: 'timestamp'; readonly seconds: bigint; readonly nanos: number };
export interface IndexCursor {
  readonly lastDocumentKey: DocumentKey;
  readonly sortValue?: IndexValue;
}
export interface IndexEntry {
  readonly documentKey: DocumentKey;
  readonly values: Readonly<Record<string, IndexValue>>;
}
export type ComparisonOperator = '=' | '<>' | '>' | '>=' | '<' | '<=';
export type SortDirection = 'ASC' | 'DESC';
export interface Filter {
  readonly field: string;
  readonly operator: ComparisonOperator;
  readonly value: IndexValue;
}
export interface Sort {
  readonly field: string;
  readonly direction: SortDirection;
}
export interface IndexQuery {
  readonly collection: string;
  readonly filters: readonly Filter[];
  readonly limit: number;
  readonly sort?: Sort;
  readonly cursor?: IndexCursor;
}
export interface IndexPage {
  readonly documentKeys: readonly DocumentKey[];
  readonly nextCursor?: IndexCursor;
}
export interface DocumentPage {
  readonly documentKeys: readonly DocumentKey[];
  readonly nextCursor?: string;
}
export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

/** Serialized bytes with defensive copies on input and output. */
export class StoredDocument {
  readonly #bytes: Uint8Array;
  constructor(content: Uint8Array) {
    if (!(content instanceof Uint8Array)) throw new TypeError('content must be Uint8Array');
    this.#bytes = new Uint8Array(content);
  }
  content(): Uint8Array {
    return this.#bytes.slice();
  }
}
export interface DocumentStore {
  put(key: DocumentKey, document: StoredDocument): Promise<void>;
  get(key: DocumentKey): Promise<StoredDocument>;
  delete(key: DocumentKey): Promise<void>;
  list(collection: string, cursor: string | undefined, limit: number): Promise<DocumentPage>;
}
export interface CollectionMetadata {
  readonly collection: string;
  readonly fields: readonly { readonly name: string; readonly type: IndexType }[];
  /** True when the index table keeps a `_rev` column and guards upserts by revision. */
  readonly revisions?: boolean;
}
export interface IndexStore {
  initialize(metadata: CollectionMetadata): Promise<void>;
  upsert(entry: IndexEntry): Promise<void>;
  delete(key: DocumentKey): Promise<void>;
  query(query: IndexQuery): Promise<IndexPage>;
  clear(collection: string): Promise<void>;
}

// Java String.isBlank excludes nonbreaking spaces.
export function text(value: unknown, name: string): string {
  if (
    typeof value !== 'string' ||
    /^[\u0009-\u000D\u001C-\u0020\u1680\u2000-\u2006\u2008-\u200A\u2028\u2029\u205F\u3000]*$/u.test(
      value,
    )
  ) {
    throw new TypeError(`${name} must be a nonblank string`);
  }
  return value;
}
export function key(collection: string, id: string): DocumentKey {
  return Object.freeze({ collection: text(collection, 'collection'), id: text(id, 'id') });
}
export function positive(value: number, name: string, max = 2_147_483_647): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > max)
    throw new RangeError(`${name} must be a positive integer <= ${max}`);
  return value;
}
export function long(value: unknown): bigint {
  if (typeof value !== 'bigint' || value < -(1n << 63n) || value > (1n << 63n) - 1n) {
    throw new TypeError('long must be a signed 64-bit bigint');
  }
  return value;
}
export function indexValue(type: IndexType, value: unknown): IndexValue {
  switch (type) {
    case 'string':
      if (typeof value === 'string') return Object.freeze({ type, value });
      break;
    case 'long':
      return Object.freeze({ type, value: long(value) });
    case 'double':
      if (typeof value === 'number' && Number.isFinite(value))
        return Object.freeze({ type, value });
      break;
    case 'boolean':
      if (typeof value === 'boolean') return Object.freeze({ type, value });
      break;
  }
  throw new TypeError(`index value must have type ${type}`);
}

/** Version (R2 etag, opaque) and revision (`r2d1-rev` metadata, 0 when absent) of a stored object. */
export interface DocumentHead {
  readonly version: string;
  readonly rev: bigint;
}
export interface VersionedDocument extends DocumentHead {
  readonly document: StoredDocument;
}
export type PutCondition = { readonly ifVersion: string } | { readonly ifAbsent: true };
export type ConditionalPutResult =
  { readonly written: true; readonly version: string } | { readonly written: false };
/** Optional store capability. Both built-in R2 adapters implement it. */
export interface VersionedDocumentStore extends DocumentStore {
  /** Rejects with `DocumentNotFoundError` when absent. */
  getVersioned(key: DocumentKey): Promise<VersionedDocument>;
  head(key: DocumentKey): Promise<DocumentHead | undefined>;
  /** Atomic with the write. Resolves `{ written: false }` when the condition fails. */
  putConditional(
    key: DocumentKey,
    document: StoredDocument,
    condition: PutCondition,
    rev: bigint,
  ): Promise<ConditionalPutResult>;
  /** Unconditional write that stamps `rev`. */
  putRevision(
    key: DocumentKey,
    document: StoredDocument,
    rev: bigint,
  ): Promise<{ readonly version: string }>;
}
/** Optional index capability. `D1IndexStore` implements it. */
export interface RevisionedIndexStore extends IndexStore {
  /** Resolves true when the row was written, false when a newer revision kept the row. */
  upsertRevision(entry: IndexEntry, rev: bigint): Promise<boolean>;
  /** Resolves true when a row was removed. */
  deleteRow(key: DocumentKey): Promise<boolean>;
}
export function isVersionedDocumentStore(store: DocumentStore): store is VersionedDocumentStore {
  const candidate = store as Partial<VersionedDocumentStore>;
  return (
    typeof candidate.getVersioned === 'function' &&
    typeof candidate.head === 'function' &&
    typeof candidate.putConditional === 'function' &&
    typeof candidate.putRevision === 'function'
  );
}
export function isRevisionedIndexStore(store: IndexStore): store is RevisionedIndexStore {
  const candidate = store as Partial<RevisionedIndexStore>;
  return (
    typeof candidate.upsertRevision === 'function' && typeof candidate.deleteRow === 'function'
  );
}
