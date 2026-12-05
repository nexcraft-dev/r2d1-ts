# Concurrency

R2 stores the documents and D1 stores the index. No transaction spans the two stores. This page describes the tools that keep concurrent writers safe: versioned reads, conditional writes, create-once, `update()` and `reindex()`. The design reasons are in [design/cas-and-reindex.md](design/cas-and-reindex.md).

## Versions

`getVersioned(id)` returns the document and its `version`. The version is the R2 etag as an opaque string. Do not parse it. A version from the Node adapter and one from the Workers adapter are equal for the same object.

```ts
const read = await orders.getVersioned('order-1'); // { document, version } or undefined
```

## Conditional put

```ts
try {
  const { version } = await orders.put(
    { ...read.document, status: 'accepted' },
    { ifVersion: read.version },
  );
} catch (error) {
  if (error instanceof ConflictError) {
    // Another writer changed the document. Read again.
  } else if (error instanceof NotFoundError) {
    // The document was deleted.
  } else throw error;
}
```

The check and the write are one atomic R2 request. If the write loses, the index is not touched. R2 answers a failed condition the same way for a changed and for a missing object, so the library sends one `head` request to tell `ConflictError` from `NotFoundError`.

## Create once

```ts
try {
  await orders.create({ id: 'sub-acme', ... });
} catch (error) {
  if (error instanceof AlreadyExistsError) { /* the key is taken */ }
}
```

`create` uses `If-None-Match: *` in the write request. There is no check-then-put. Use it for unique keys such as a subdomain or an idempotency key: make the unique value the document ID of a small collection.

## Read-modify-write

```ts
const { document, version } = await orders.update('order-1', (order) => {
  if (order.status !== 'pending') throw new Error('not pending'); // aborts, writes nothing
  return { ...order, status: 'accepted' };
});
```

`update` reads, calls your function, and writes with the version it read. On `ConflictError` it reads again and repeats, up to `maxAttempts` (default 5). Rules:

- Your function must be free of side effects. It can run more than once.
- A thrown error aborts the update and is not retried.
- The function must not change the document ID.
- A missing document gives `NotFoundError`.
- After the last attempt the last `ConflictError` is thrown.
- A write that was committed is never repeated. If the index write then fails, you get a `PartialFailureError` (see below), not a retry.

Heavy contention on one document is slow, because every retry costs one R2 read, one R2 write and one D1 statement. Keep hot counters out of one document if you can.

## Out-of-order index writes (`revisions: true`)

Two writers can both win in R2 and then finish their index writes in the wrong order. The index then keeps the old values. To prevent this, enable revisions in the schema:

```ts
const schema = defineSchema<Order>({
  collection: 'orders',
  id: 'id',
  indexes: { status: 'string', createdAt: 'long' },
  revisions: true,
});
```

- Every write stores a revision in the R2 custom metadata key `r2d1-rev`.
- The D1 table gets a `_rev INTEGER NOT NULL DEFAULT 0` column when the collection opens. The change is additive and safe for a table that has rows. Old rows have revision 0.
- An index write is applied only if its revision is equal to or newer than the stored one.
- `_rev` is a reserved field name.
- The stores must support revisions. The built-in R2 and D1 stores do.

The option is off by default, because it changes the table layout. `create`, `put` with `ifVersion`, `update` and `reindex` work without it. Only the ordering guard needs it.

## Index repair

If the index write fails after the R2 write, `put`, `create` and `update` throw `PartialFailureError`. The error has `collection`, `id`, `rev`, `step` (`index-upsert` or `index-delete`) and `cause`. The document is stored. Queue a repair:

```ts
try {
  await orders.update('order-1', change);
} catch (error) {
  if (error instanceof PartialFailureError)
    await queue.send({ collection: error.collection, id: error.id });
  else throw error;
}
// In the consumer:
const result = await orders.reindex(id); // 'REINDEXED' | 'REMOVED' | 'NOOP'
```

`reindex(id)` reads the object. If it exists, the index row is written. If it is absent, the row is removed. It then reads the object again and repeats if it changed during the repair, so it can run beside normal writes. It is safe to run twice.

| Result      | Meaning                                                                             |
| ----------- | ----------------------------------------------------------------------------------- |
| `REINDEXED` | The row was written.                                                                |
| `REMOVED`   | The object is absent and a row was removed.                                         |
| `NOOP`      | Nothing changed: no object and no row, or the index already holds a newer revision. |

A query that meets a row without an object fails the whole page with `InconsistentStateError`. `reindex(id)` of that ID removes the row.

## Limits you must know

- A storage error (for example a network failure) during a conditional write has an **unknown outcome**. The write may have committed. Read the document again before you repeat the change.
- Plain `put(doc)` has no check. Do not mix it with conditional writes on the same document.
- Delete is not conditional.
- Revisions use `max(read revision + 1, Date.now())`. Large clock skew between writers can lower a revision.
- Each `collection()` call checks the D1 schema. The benchmark shows 16 D1 statements per call for five indexed fields. Open the collection once per Worker isolate, not per request, when you can.

## Tests

| Suite                  | Command             | Runs against                                                         |
| ---------------------- | ------------------- | -------------------------------------------------------------------- |
| Unit                   | `npm test`          | Fake R2 and SQLite SQL                                               |
| Workers runtime        | `npm test`          | Miniflare (Workerd) R2 and D1 bindings, emulated                     |
| Live, Node adapters    | `npm run test:live` | Real R2 (S3 API) and real D1 (REST)                                  |
| Live, Workers bindings | `npm run test:live` | The fixture Worker on real R2 and D1 through `wrangler dev --remote` |

The live suites are skipped unless `R2D1_IT_ALLOW_MUTATIONS=true`. Use dedicated test resources. The variables are the same as in the README (`R2D1_IT_R2_ENDPOINT`, `R2D1_IT_R2_BUCKET_NAME`, `R2D1_IT_R2_ACCESS_KEY_ID`, `R2D1_IT_R2_SECRET_ACCESS_KEY`, `R2D1_IT_D1_ACCOUNT_ID`, `R2D1_IT_D1_DATABASE_ID`, `R2D1_IT_D1_API_TOKEN`). The tests create a unique collection, delete their documents and print the table name for manual removal. Secrets are never printed.

To test the Workers bindings on real R2, run the fixture Worker next to real bindings. These steps have not been run against real Cloudflare resources yet. Check them on the first run. Create a dedicated bucket and database, then use a `wrangler.toml` outside the repository:

```toml
name = "r2d1-cas-it"
main = "/path/to/r2d1-ts/test/fixtures/cas-worker.ts"
compatibility_date = "2026-07-30"
[[r2_buckets]]
binding = "BUCKET"
bucket_name = "<dedicated-test-bucket>"
[[d1_databases]]
binding = "DB"
database_name = "<dedicated-test-database>"
database_id = "<database-id>"
```

```sh
npx wrangler dev --remote            # serves on http://localhost:8787
R2D1_IT_ALLOW_MUTATIONS=true R2D1_IT_WORKER_URL=http://localhost:8787 npm run test:live
```

The fixture has test-only routes (`/_drop-row`, `/_drop-object`) that damage data on purpose. Run it only with `wrangler dev`. Never deploy it. The test refuses a URL that is not local.

## Benchmark

`npm run bench` measures one query workload without any optimization. Results are in the design document.
