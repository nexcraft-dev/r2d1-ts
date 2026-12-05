import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  AlreadyExistsError,
  ConflictError,
  R2D1,
  ReindexResult,
  defineSchema,
  jsonCodec,
} from '../../dist/index.js';
import { NodeR2DocumentStore, NodeD1IndexStore } from '../../dist/node/index.js';
import { runCasSuite } from '../cas-suite.mjs';

/**
 * Opt-in checks against real Cloudflare resources. Nothing runs unless
 * R2D1_IT_ALLOW_MUTATIONS=true. Use dedicated test resources only. Secrets are read from the
 * environment and are never printed.
 */
const enabled = process.env.R2D1_IT_ALLOW_MUTATIONS === 'true';
const required = (name) => {
  const value = process.env[name];
  assert.ok(value, `Missing ${name}`);
  return value;
};
const skip = !enabled && 'Set R2D1_IT_ALLOW_MUTATIONS=true and dedicated test credentials';

test('live R2 (S3 API) and D1 (REST): CAS, create-once, update and reindex', { skip }, async () => {
  const documents = new NodeR2DocumentStore({
    endpoint: required('R2D1_IT_R2_ENDPOINT'),
    bucket: required('R2D1_IT_R2_BUCKET_NAME'),
    accessKeyId: required('R2D1_IT_R2_ACCESS_KEY_ID'),
    secretAccessKey: required('R2D1_IT_R2_SECRET_ACCESS_KEY'),
  });
  const indexes = new NodeD1IndexStore({
    accountId: required('R2D1_IT_D1_ACCOUNT_ID'),
    databaseId: required('R2D1_IT_D1_DATABASE_ID'),
    apiToken: required('R2D1_IT_D1_API_TOKEN'),
  });
  const collectionName = 'r2d1_ts_cas_' + randomUUID().replaceAll('-', '');
  const schema = defineSchema({
    collection: collectionName,
    id: 'id',
    indexes: { status: 'string' },
    revisions: true,
  });
  const codec = jsonCodec((value) => {
    assert.equal(typeof value?.id, 'string');
    return value;
  });
  const orders = await new R2D1(documents, indexes).collection(schema, codec);
  const ids = [];
  const id = (name) => {
    const value = `${name}-${randomUUID().slice(0, 8)}`;
    ids.push(value);
    return value;
  };
  try {
    // create-once on real R2: exactly one of ten concurrent creates wins.
    const once = id('once');
    const creates = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => orders.create({ id: once, status: `c${i}` })),
    );
    assert.equal(creates.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(
      creates
        .filter((r) => r.status === 'rejected')
        .every((r) => r.reason instanceof AlreadyExistsError),
    );

    // The version is an unquoted etag and one winner takes a shared version.
    const cas = id('cas');
    const { version } = await orders.create({ id: cas, status: 'new' });
    assert.match(version, /^[0-9a-f]+(-\d+)?$/);
    assert.equal((await orders.getVersioned(cas)).version, version);
    const puts = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) =>
        orders.put({ id: cas, status: `p${i}` }, { ifVersion: version }),
      ),
    );
    assert.equal(puts.filter((r) => r.status === 'fulfilled').length, 1);
    assert.ok(
      puts.filter((r) => r.status === 'rejected').every((r) => r.reason instanceof ConflictError),
    );

    // A counter keeps every increment.
    const counter = id('counter');
    await orders.create({ id: counter, status: 'count', n: 0 });
    await Promise.all(
      Array.from({ length: 10 }, () =>
        orders.update(counter, (d) => ({ ...d, n: d.n + 1 }), { maxAttempts: 50 }),
      ),
    );
    assert.equal((await orders.get(counter)).n, 10);

    // reindex repairs a missing row and removes the row of a deleted object.
    await indexes.deleteRow({ collection: collectionName, id: counter });
    assert.equal(await orders.reindex(counter), ReindexResult.REINDEXED);
    await documents.delete({ collection: collectionName, id: counter });
    assert.equal(await orders.reindex(counter), ReindexResult.REMOVED);
    assert.equal(await orders.reindex(counter), ReindexResult.NOOP);
  } finally {
    try {
      for (const value of ids)
        await documents.delete({ collection: collectionName, id: value }).catch(() => undefined);
      await indexes.clear(collectionName);
    } finally {
      documents.close();
    }
    console.log(`Live CAS test table retained for manual removal: ${collectionName}`);
  }
});

// The Workers binding on real R2 needs a Worker that runs next to real bindings. Run the fixture
// with `wrangler dev --remote` (see docs/concurrency.md) and pass its local URL.
test(
  'live Workers R2/D1 bindings through the CAS fixture Worker',
  { skip: !enabled || !process.env.R2D1_IT_WORKER_URL ? skip || 'Set R2D1_IT_WORKER_URL' : false },
  async () => {
    const base = new URL(required('R2D1_IT_WORKER_URL'));
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'Use a local dev URL');
    const call = async (path, body) => {
      const response = await fetch(new URL(path, base), {
        method: body === undefined ? 'GET' : 'POST',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    await runCasSuite(call);
  },
);
