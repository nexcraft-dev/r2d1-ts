# Design: optimistic concurrency, create-if-absent, per-document reindex

Status: implemented in the TypeScript package only. Java is not changed.

## 1. Phase 0 findings (state before this change)

All paths are in this repository unless noted. Java paths are from the checkout
`../r2d1` at commit `d7eeaa0`.

| #   | Question                                    | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Version (etag) on read, or conditional put? | No. `DocumentStore.get` returns only bytes (`src/core/model.ts:62-67`). The Node adapter drops S3 response metadata (`src/node/r2.ts:84-94`). The Workers adapter calls `put(key, bytes)` with no options (`src/workers/index.ts:27-37`).                                                                                                                                                                                                                                                                                                                                                    |
| 2   | Create-if-absent?                           | No. `put` always overwrites (`src/core/collection.ts:73-90`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3   | Reindex of one document?                    | No. Only `rebuildIndex()` (`src/core/collection.ts:121-160`). It clears the collection and needs writes to be paused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 4   | Java?                                       | None of the above exist. `DocumentStore.put` is "creates or replaces" (`spi/DocumentStore.java:45-54`). `R2DocumentStore.get` drops response metadata (`r2/R2DocumentStore.java:131-143`). `PutObjectRequest` sets only bucket and key (`:124-126`). Only `rebuildIndex` exists (`internal/persistence/PersistentR2D1Collection.java:80-89`).                                                                                                                                                                                                                                                |
| 5   | Index SQL, columns, schema validation?      | `compileUpsert` (`src/storage/d1.ts:63-81`): `INSERT ... ON CONFLICT("document_id") DO UPDATE SET <fields>`. Columns: `document_id TEXT PRIMARY KEY NOT NULL` and up to five typed `NOT NULL` fields (`src/core/schema.ts:27`). DDL: `d1.ts:235-239`. On open, `initializeSchema` reads `PRAGMA table_info`, creates the table if it is empty, validates `document_id` and each declared field, and adds missing columns only to an empty table (`d1.ts:193-275`). Java uses the same layout (`d1/internal/sql/D1SqlCompiler.java:32-71`, `d1/internal/schema/D1SchemaManager.java:31-137`). |
| 6   | Error types?                                | `StorageError` family (`Access`, `Unavailable`, `Operation`, `DocumentNotFoundError`) and `PersistenceError` family (`PartialFailureError(message, documentKey, cause)`, `InconsistentStateError`, `AdmissionRejectedError`) in `src/core/errors.ts`. Java has `PartialFailure` and `InconsistentState` with only `documentKey` (`PersistenceException.java:29-87`).                                                                                                                                                                                                                         |

Corrections to the starting beliefs:

- `get` and `delete` exist in TypeScript (`collection.ts:91,103`). The README Node example shows them.
- TypeScript has no filesystem adapter. The "last write wins" note belongs to the Java filesystem adapter.
- `put` is: R2 write, then index upsert. There is no transaction across the two stores. Confirmed.

### R2 behavior (checked against Cloudflare documentation and Miniflare)

- Workers binding: `put(key, value, { onlyIf })` returns `null` when the condition fails. `onlyIf` is an `R2Conditional` or a `Headers` object. All conditional headers except `If-Range` are supported.
- S3 API: `If-Match` and `If-None-Match` on `PutObject` are evaluated atomically with the commit. `If-None-Match: *` is documented as safe create-once. `If-Match` on an absent key fails with 412.
- Miniflare 4.20260730.0 (spike, this repository):
  - `Headers({'If-None-Match':'*'})` and `{ etagDoesNotMatch: '*' }` both give create-once.
  - 20 concurrent creates of one key: 1 winner. 50 concurrent `etagMatches` writes with one etag: 1 winner.
  - `etagMatches` on an absent key returns `null`.
  - The etag is the MD5 of the body (unquoted in `object.etag`). The same bytes give the same etag.
  - A `put` without `customMetadata` removes the old custom metadata.
- The emulator is not proof for real R2. The opt-in live suite (section 6) exists for that.

## 2. Design

### 2.1 Version

`version` is the R2 etag as an opaque string, without quotes and without a `W/` prefix. Both adapters normalize it, so a version from the Node adapter works in the Workers adapter.

### 2.2 Revision (`rev`)

- Stored in R2 `customMetadata["r2d1-rev"]` as a decimal string. It is not in the document body, so codecs do not change.
- Missing or legacy = 0.
- A conditional write sets `rev = max(readRev + 1, Date.now())`.

**Deviation from the task text** (`rev = readRev + 1`): the etag is a content hash. Sequence A, B, A gives the same etag twice. A stale writer that read the first A can then pass the etag check and write `readRev + 1`, which is lower than the revision already in the index. The index guard rejects that write, and `reindex` is blocked too. The `max(..., Date.now())` rule keeps the new revision above every earlier revision, except under clock skew between writers. It also removes the need for a read before an unconditional `put`.

### 2.3 Index revision guard (opt-in)

`defineSchema({ ..., revisions: true })` turns the guard on for a collection.

- The index table gets `"_rev" INTEGER NOT NULL DEFAULT 0`. On open this is added by `ALTER TABLE ... ADD COLUMN`. SQLite accepts it on a table that already has rows because the default is constant. `_rev` is a reserved field name.
- The upsert applies only if the incoming revision is not lower:

  ```sql
  INSERT INTO "t" ("document_id", ..., "_rev") VALUES (?1, ..., CAST(?n AS INTEGER))
  ON CONFLICT("document_id") DO UPDATE SET ..., "_rev" = excluded."_rev"
  WHERE excluded."_rev" >= "t"."_rev"
  RETURNING "document_id"
  ```

  `RETURNING` tells the caller if the row was written (the D1 transport returns rows, not a change count).

- `>=` lets an unconditional `put` (same revision) still update the index.

**Deviation from the task text** (a `_rev` column for every collection): existing tests assert the exact table layout (`test/workers.test.mjs`, `test/d1.test.mjs`) and Java tests assert exact SQL. The task requires all existing tests to pass unchanged. The default is therefore off. CAS, create and update need only the etag and work with or without the flag. The flag only fixes out-of-order index writes. Making it the default is a later decision.

On a revisioned collection a plain `put` also stamps `rev = Date.now()`. On other collections `put` issues the same storage commands as before.

### 2.4 Operations

| API                                       | Behavior                                                                                                                                                                                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getVersioned(id)`                        | `{ document, version }` or `undefined`.                                                                                                                                                                           |
| `put(doc, { ifVersion })`                 | Conditional write. Mismatch: `ConflictError`. Object absent: `NotFoundError`. The two cases use a `head` after a failed write.                                                                                    |
| `create(doc)`                             | `If-None-Match: *` in one atomic write. Key exists: `AlreadyExistsError`. There is no check-then-put.                                                                                                             |
| `update(id, mutate, { maxAttempts = 5 })` | Read, `mutate`, conditional write. Retries only on `ConflictError`. A throw in `mutate` aborts with no write. Absent: `NotFoundError`. A `PartialFailureError` is never retried, because the write has committed. |
| `reindex(id)`                             | Reads R2 (revision, version). Present: guarded upsert. Absent: delete the row. Then re-reads the object. If it changed, repeats (max 5). Returns `REINDEXED`, `REMOVED` or `NOOP`.                                |

`NOOP` means the guard kept a newer row, or the object and the row are both absent.

If a conditional write loses, the index is not touched.

`PartialFailureError` now carries `collection`, `id`, `rev` and `step` (`index-upsert` or `index-delete`). An application can queue `reindex(id)` from it.

### 2.5 Known limits

- A storage error (network failure) during a conditional write has an unknown outcome. The write may have committed. R2 documents a reconcile method with a write id in custom metadata. It is not implemented here.
- Mixing plain `put` with CAS writes on one document is last-write-wins.
- A delayed index upsert can recreate the row of a deleted document. `reindex(id)` removes it.
- Clock skew larger than the gap between two writers can lower a revision.
- `rebuildIndex` needs no change in meaning. On a revisioned collection it keeps each row's real revision.

## 3. Byte-level contract for Java (TODO, not implemented)

Java must follow this contract to stay compatible with the TypeScript package:

- R2 custom metadata key: `r2d1-rev`. Value: decimal string of a signed 64-bit integer, no sign for values >= 0, no leading zeros. Missing key = 0. On S3 it is the header `x-amz-meta-r2d1-rev`.
- Version: the object ETag without quotes.
- D1 column: `"_rev" INTEGER NOT NULL DEFAULT 0`. Java upserts that list only indexed columns keep working, and the column is ignored by Java's schema validator today (`D1SchemaManager.java:114-137`).
- Guard: `ON CONFLICT("document_id") DO UPDATE SET <fields>, "_rev" = excluded."_rev" WHERE excluded."_rev" >= "<table>"."_rev"`.
- Revision rule: `max(readRev + 1, epochMillis)` for CAS writes and `epochMillis` for plain puts on revisioned collections.
- Error names: `ConflictError`, `NotFoundError`, `AlreadyExistsError`. `PartialFailure` gets `collection`, `id`, `rev` and `step`.
- Java tests that assert exact upsert and DDL strings (`D1SqlCompilerTest`, `D1SchemaManagerTest`, `D1IndexStoreTest`) must be updated when Java adopts this.

## 4. Tests

| File                        | Covers                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/cas.test.mjs`         | Fake versioned R2 and real SQLite SQL: 50 concurrent conditional puts (1 winner), 50 concurrent counter updates (final 50), 20 concurrent creates (1 winner), index failure injection and `reindex` repair (twice), out-of-order upserts (with the guard and, as a control, without it), `reindex` of a deleted object, a lost write leaves the index untouched, legacy objects and a populated legacy table, `maxAttempts`, `rebuildIndex` keeps revisions. |
| `test/cas-workers.test.mjs` | The same concurrency cases through the Workers adapters on Miniflare (Workerd) R2 and D1 bindings, 50 and 20 parallel requests. Also checks the `r2d1-rev` metadata, the `_rev` column and the table layout.                                                                                                                                                                                                                                                 |
| `test/live/cas.test.mjs`    | Opt-in. Node adapters on real R2 (S3 API) and D1 (REST). Workers bindings on real R2 through the fixture Worker and `wrangler dev --remote`.                                                                                                                                                                                                                                                                                                                 |

All 39 tests that existed before this change pass without modification.

The Miniflare tests use an emulated R2. They are evidence of the library logic and of the binding contract, not proof of real R2 atomicity. The live suites are the proof, and they need credentials (`docs/concurrency.md`).

## 5. Benchmark

Command: `npm run bench` (`bench/orders.mjs`). It seeds 300 order-like documents (about 300 bytes of JSON each) and runs the query `status = accepted AND createdAt >= from AND createdAt < to`, sorted by `createdAt` descending, with cursor paging. 150 documents match. Nothing is optimized. The hydration concurrency is the default 16.

Deviation: the task asks for six indexed fields. The library allows five at most (`src/core/schema.ts:27`, the Java contract). The benchmark uses five: `status`, `createdAt`, `customer`, `total`, `express`. `_rev` is the extra column and does not count.

Environment: Node 24 on macOS, Miniflare 4.20260730.0 (Workerd local), one machine. **Latency is local emulation, not Cloudflare network time.** Only the request counts are independent of the environment.

| Workload  | Pages                 | R2 GET | D1 queries | Subrequests in one invocation | Page latency (p50 / p95 / max) | Whole loop (median) |
| --------- | --------------------- | ------ | ---------- | ----------------------------- | ------------------------------ | ------------------- |
| limit 100 | 2 (100 + 50 items)    | 150    | 2          | 152                           | 18 / 26 / 26 ms                | 33 ms               |
| limit 20  | 8 (7 x 20 + 10 items) | 150    | 8          | 158                           | 4 / 7 / 14 ms                  | 32 ms               |

Notes:

- Each result item costs one R2 GET. A page of 100 costs 100 R2 GETs and one D1 query. There is no batch read.
- `collection()` runs 16 D1 statements for this schema (`PRAGMA table_info`, index checks and so on), before the first query. It runs on every call. These are not in the table above.
- Subrequest limits (Cloudflare documentation, checked in this session): Workers Free allows 50 external subrequests and 1,000 subrequests to Cloudflare services (R2, D1) per invocation. Workers Paid allows 10,000 by default. The D1 limits page still lists 50 queries on Free, so the two pages disagree. A page of 100 plus the schema checks is about 117 subrequests. This is under the Free limit for services (1,000) and the Paid limit. It is over 50. A page of 100 on a Free plan is safe only if R2 and D1 count as internal services.
- Real latency needs real R2 and D1. Run `bench/orders.mjs` with remote bindings to measure it.

## 6. Opt-in live suite

See `docs/concurrency.md`. It was not run in the session that wrote this document, because no credentials were in the environment.
