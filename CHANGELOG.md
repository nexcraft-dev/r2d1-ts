# Changelog

## Unreleased

Suggested version: minor (1.1.0). All changes are additive. The release workflow selects patch versions only, so a minor release needs a manual decision.

### Added

- `getVersioned(id)` returns the document with its version (the R2 etag).
- `put(document, { ifVersion })` writes only if the stored version matches. It throws `ConflictError` or `NotFoundError`.
- `create(document)` writes only if the key is absent, in one atomic R2 request. It throws `AlreadyExistsError`.
- `update(id, mutate, { maxAttempts })` reads, mutates and writes conditionally, and retries on `ConflictError`.
- `reindex(id)` repairs the index row of one document and returns `REINDEXED`, `REMOVED` or `NOOP`.
- `defineSchema({ revisions: true })` adds a `_rev` column and applies index writes only for equal or newer revisions. Revisions are stored in the R2 custom metadata key `r2d1-rev`.
- `PartialFailureError` has `collection`, `id`, `rev` and `step`.
- `VersionedDocumentStore` and `RevisionedIndexStore` interfaces. The built-in R2 and D1 stores implement them.
- `npm run bench` and the opt-in live suite `test/live/cas.test.mjs`.
- Documentation: `docs/concurrency.md`, `docs/design/cas-and-reindex.md`.

### Changed

- `_rev` is a reserved indexed field name.

### Unchanged

- `put(document)`, `get`, `delete`, `query` and `rebuildIndex` behave as before for collections without `revisions: true`. The R2 and D1 commands they issue are the same.
