import type { DocumentKey } from './model.js';

export class StorageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}
export class StorageAccessError extends StorageError {}
export class StorageUnavailableError extends StorageError {}
export class StorageOperationError extends StorageError {}
export class DocumentNotFoundError extends StorageError {
  constructor(readonly documentKey: DocumentKey) {
    super(`Document not found: ${documentKey.collection}/${documentKey.id}`);
  }
}
export class PersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}
export type PartialFailureStep = 'index-upsert' | 'index-delete';
export interface PartialFailureDetails {
  readonly rev?: bigint;
  readonly step?: PartialFailureStep;
}
/** The authoritative write succeeded and the index write failed. Queue `reindex(id)` to repair it. */
export class PartialFailureError extends PersistenceError {
  readonly rev: bigint | undefined;
  readonly step: PartialFailureStep;
  constructor(
    message: string,
    readonly documentKey: DocumentKey,
    cause: unknown,
    details: PartialFailureDetails = {},
  ) {
    super(message, { cause });
    this.rev = details.rev;
    this.step = details.step ?? 'index-upsert';
  }
  get collection(): string {
    return this.documentKey.collection;
  }
  get id(): string {
    return this.documentKey.id;
  }
}
export class InconsistentStateError extends PersistenceError {
  constructor(
    message: string,
    readonly documentKey: DocumentKey,
    cause?: unknown,
  ) {
    super(message, { cause });
  }
}
export class AdmissionRejectedError extends PersistenceError {}
/** A conditional write lost because the stored version differs from `ifVersion`. */
export class ConflictError extends PersistenceError {
  constructor(
    message: string,
    readonly documentKey: DocumentKey,
  ) {
    super(message);
  }
}
/** A conditional write or update targets a document that does not exist. */
export class NotFoundError extends PersistenceError {
  constructor(
    message: string,
    readonly documentKey: DocumentKey,
  ) {
    super(message);
  }
}
/** `create` found an existing document with the same key. */
export class AlreadyExistsError extends PersistenceError {
  constructor(
    message: string,
    readonly documentKey: DocumentKey,
  ) {
    super(message);
  }
}
