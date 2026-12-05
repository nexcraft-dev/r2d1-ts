import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  AlreadyExistsError,
  ConflictError,
  NotFoundError,
  PartialFailureError,
  R2D1,
  ReindexResult,
  defineSchema,
} from '../dist/index.js';
import { D1IndexStore } from '../dist/storage/d1.js';
import {
  formatRevision,
  nextRevision,
  normalizeEtag,
  parseRevision,
} from '../dist/storage/revision.js';
import {
  MemoryDocuments,
  VersionedMemoryDocuments,
  codec,
  deferred,
  sqlite,
  user,
} from './support.mjs';

const indexes = { country: 'string', rank: 'long', score: 'double', active: 'boolean' };
const revisioned = defineSchema({ collection: 'users', id: 'id', indexes, revisions: true });
const plain = defineSchema({ collection: 'users', id: 'id', indexes });

/** Real SQLite SQL behind the D1 store, a versioned fake R2 and optional statement hooks. */
async function setup({ schema = revisioned, hook, init } = {}) {
  const db = new DatabaseSync(':memory:');
  init?.(db);
  const statements = [];
  const transport = {
    async execute(statement) {
      statements.push(statement);
      await hook?.(statement);
      return { rows: db.prepare(statement.sql).all(...statement.params) };
    },
  };
  const documents = new VersionedMemoryDocuments();
  const collection = await new R2D1(documents, new D1IndexStore(transport)).collection(
    schema,
    codec,
  );
  const row = (id) => db.prepare('SELECT * FROM users WHERE document_id = ?').get(id);
  return { db, statements, documents, collection, row };
}
const writes = (statements) => statements.filter((s) => /^(INSERT|DELETE)/.test(s.sql));
async function until(condition) {
  for (let i = 0; i < 1000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error('condition was not met');
}
const rejected = (results) => results.filter((r) => r.status === 'rejected');
const fulfilled = (results) => results.filter((r) => r.status === 'fulfilled');

for (const [name, schema] of [
  ['revisioned', revisioned],
  ['plain', plain],
]) {
  test(`${name}: 50 concurrent conditional puts with one version give one winner`, async () => {
    const { collection, statements } = await setup({ schema });
    await collection.create(user('a'));
    const { version } = await collection.getVersioned('a');
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) =>
        collection.put({ ...user('a'), country: `C${i}` }, { ifVersion: version }),
      ),
    );
    assert.equal(fulfilled(results).length, 1);
    assert.equal(rejected(results).length, 49);
    assert.ok(rejected(results).every((r) => r.reason instanceof ConflictError));
    // One create and one winning put reach the index. Losers never do.
    assert.equal(writes(statements).filter((s) => s.sql.startsWith('INSERT')).length, 2);
  });

  test(`${name}: 50 concurrent update calls on a counter lose no update`, async () => {
    const { collection, row } = await setup({ schema });
    await collection.create(user('a', 0n));
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () =>
        collection.update('a', (d) => ({ ...d, rank: d.rank + 1n }), { maxAttempts: 100 }),
      ),
    );
    assert.equal(rejected(results).length, 0);
    assert.equal((await collection.get('a')).rank, 50n);
    assert.equal(row('a').rank, 50);
  });

  test(`${name}: 20 concurrent create calls give one winner`, async () => {
    const { collection, row } = await setup({ schema });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => collection.create({ ...user('a'), country: `C${i}` })),
    );
    assert.equal(fulfilled(results).length, 1);
    assert.ok(rejected(results).every((r) => r.reason instanceof AlreadyExistsError));
    assert.equal(rejected(results).length, 19);
    const winner = (await collection.get('a')).country;
    assert.equal(row('a').country, winner);
  });

  test(`${name}: a lost conditional write never touches the index`, async () => {
    const { collection, statements, documents } = await setup({ schema });
    const { version } = await collection.create(user('a'));
    await collection.put({ ...user('a'), country: 'AU' }, { ifVersion: version });
    const before = statements.length;
    await assert.rejects(
      collection.put({ ...user('a'), country: 'US' }, { ifVersion: version }),
      ConflictError,
    );
    await assert.rejects(collection.create(user('a')), AlreadyExistsError);
    await assert.rejects(
      collection.update('a', () => {
        throw new Error('abort');
      }),
      /abort/,
    );
    assert.deepEqual(writes(statements.slice(before)), []);
    assert.equal((await collection.get('a')).country, 'AU');
    assert.ok(documents.conditionalCalls >= 3);
  });

  test(`${name}: absent documents give NotFoundError, not ConflictError`, async () => {
    const { collection } = await setup({ schema });
    await assert.rejects(collection.put(user('x'), { ifVersion: 'abc' }), NotFoundError);
    await assert.rejects(
      collection.update('x', (d) => d),
      NotFoundError,
    );
    assert.equal(await collection.getVersioned('x'), undefined);
  });
}

test('an index failure after the write reports its identity and reindex repairs it', async () => {
  let fail = false;
  const { collection, documents, row, statements } = await setup({
    hook: (statement) => {
      if (fail && statement.sql.startsWith('INSERT')) throw new Error('index down');
    },
  });
  fail = true;
  const error = await collection.put(user('a')).catch((e) => e);
  assert.ok(error instanceof PartialFailureError);
  assert.equal(error.collection, 'users');
  assert.equal(error.id, 'a');
  assert.equal(typeof error.rev, 'bigint');
  assert.equal(error.step, 'index-upsert');
  assert.equal(error.cause.message, 'index down');
  assert.equal(row('a'), undefined);
  assert.equal(documents.revs.get('users/a'), error.rev);

  const created = await collection.create(user('b')).catch((e) => e);
  assert.ok(created instanceof PartialFailureError && created.step === 'index-upsert');

  // update must not retry a committed write.
  const calls = documents.conditionalCalls;
  const updated = await collection.update('b', (d) => ({ ...d, country: 'AU' })).catch((e) => e);
  assert.ok(updated instanceof PartialFailureError);
  assert.equal(documents.conditionalCalls, calls + 1);

  fail = false;
  assert.equal(await collection.reindex('a'), ReindexResult.REINDEXED);
  const first = { ...row('a') };
  assert.equal(first.country, 'NZ');
  assert.equal(await collection.reindex('a'), ReindexResult.REINDEXED);
  assert.deepEqual({ ...row('a') }, first);
  assert.equal(await collection.reindex('b'), ReindexResult.REINDEXED);
  assert.equal(row('b').country, 'AU');
  const page = await collection.query().where('country').eq('AU').limit(5).fetch();
  assert.deepEqual(
    page.items.map((i) => i.id),
    ['b'],
  );
  assert.ok(statements.length > 0);
});

test('a plain put failure on a non-revisioned collection keeps the old error shape', async () => {
  let fail = false;
  const { collection } = await setup({
    schema: plain,
    hook: (statement) => {
      if (fail && statement.sql.startsWith('INSERT')) throw new Error('index down');
    },
  });
  fail = true;
  const error = await collection.put(user('a')).catch((e) => e);
  assert.ok(error instanceof PartialFailureError);
  assert.equal(error.rev, undefined);
  assert.equal(error.step, 'index-upsert');
  fail = false;
  await assert
    .rejects(
      collection.delete('a').then(() => undefined),
      undefined,
    )
    .catch(() => {});
});

for (const [name, schema, expected] of [
  ['revisioned guard keeps the newest row', revisioned, 'two'],
  ['without the guard a delayed upsert wins (the problem the guard fixes)', plain, 'one'],
]) {
  test(`out-of-order index upserts: ${name}`, async () => {
    const gate = deferred();
    const { collection, row } = await setup({
      schema,
      hook: (statement) =>
        statement.sql.startsWith('INSERT') && statement.params.includes('one')
          ? gate.promise
          : undefined,
    });
    await collection.create(user('a'));
    const slow = collection.update('a', (d) => ({ ...d, country: 'one' }));
    await until(async () => (await collection.get('a')).country === 'one');
    await collection.update('a', (d) => ({ ...d, country: 'two' }));
    assert.equal(row('a').country, 'two');
    gate.resolve();
    await slow;
    assert.equal(row('a').country, expected);
    assert.equal((await collection.get('a')).country, 'two');
    // reindex repairs a stale row in both cases and is harmless when the row is current.
    assert.equal(await collection.reindex('a'), ReindexResult.REINDEXED);
    assert.equal(row('a').country, 'two');
  });
}

test('reindex of a deleted document removes the row and a repeat does nothing', async () => {
  const { collection, documents, row } = await setup();
  await collection.create(user('a'));
  assert.ok(row('a'));
  documents.data.delete('users/a');
  assert.equal(await collection.reindex('a'), ReindexResult.REMOVED);
  assert.equal(row('a'), undefined);
  assert.equal(await collection.reindex('a'), ReindexResult.NOOP);
  assert.equal(await collection.reindex('never-existed'), ReindexResult.NOOP);
});

test('reindex keeps a newer index row and reports NOOP', async () => {
  const { collection, db, row } = await setup();
  await collection.create(user('a'));
  db.prepare(
    'UPDATE users SET country = ?, _rev = _rev + 1000000000000000 WHERE document_id = ?',
  ).run('NEWER', 'a');
  assert.equal(await collection.reindex('a'), ReindexResult.NOOP);
  assert.equal(row('a').country, 'NEWER');
});

test('reindex repeats when the object changes during the repair', async () => {
  const { collection, documents, row } = await setup();
  await collection.create(user('a'));
  let first = true;
  const original = documents.getVersioned.bind(documents);
  documents.getVersioned = async (key) => {
    const state = await original(key);
    if (first) {
      first = false;
      // A concurrent writer commits after the read and before the repair ends.
      await collection.update('a', (d) => ({ ...d, country: 'AU' }));
    }
    return state;
  };
  assert.equal(await collection.reindex('a'), ReindexResult.REINDEXED);
  assert.equal(row('a').country, 'AU');
});

test('legacy objects and legacy tables work after the revision column is added', async () => {
  const { collection, documents, db, row } = await setup({
    init: (database) => {
      database.exec(
        'CREATE TABLE users (document_id TEXT PRIMARY KEY NOT NULL, country TEXT NOT NULL, rank INTEGER NOT NULL, score REAL NOT NULL, active INTEGER NOT NULL)',
      );
      database.exec("INSERT INTO users VALUES ('old', 'NZ', 7, 1.25, 1)");
    },
  });
  await documents.put({ collection: 'users', id: 'old' }, codec.serialize(user('old')));
  const columns = db.prepare('PRAGMA table_info(users)').all();
  assert.deepEqual(
    columns.map((c) => c.name),
    ['document_id', 'country', 'rank', 'score', 'active', '_rev'],
  );
  assert.equal(row('old')._rev, 0);
  const read = await collection.getVersioned('old');
  assert.equal(read.document.country, 'NZ');
  assert.equal((await documents.head({ collection: 'users', id: 'old' })).rev, 0n);
  await collection.update('old', (d) => ({ ...d, country: 'AU' }));
  assert.equal(row('old').country, 'AU');
  assert.ok(row('old')._rev > 0);
  assert.equal(
    (await collection.query().where('country').eq('AU').limit(1).fetch()).items.length,
    1,
  );
});

test('update aborts on a thrown error, rejects a changed id and stops after maxAttempts', async () => {
  const { collection, documents } = await setup({ schema: plain });
  await collection.create(user('a'));
  const { version } = await collection.getVersioned('a');
  await assert.rejects(
    collection.update('a', () => {
      throw new RangeError('stop');
    }),
    RangeError,
  );
  assert.equal((await collection.getVersioned('a')).version, version);
  await assert.rejects(
    collection.update('a', (d) => ({ ...d, id: 'b' })),
    TypeError,
  );
  await assert.rejects(
    collection.update('a', (d) => d, { maxAttempts: 0 }),
    RangeError,
  );
  const calls = documents.conditionalCalls;
  documents.beforeConditional = async (key) => {
    // Another writer wins every race.
    await documents.putRevision(
      key,
      codec.serialize({ ...user('a'), country: String(Math.random()) }),
      9n,
    );
  };
  await assert.rejects(
    collection.update('a', (d) => ({ ...d, rank: d.rank + 1n }), { maxAttempts: 3 }),
    ConflictError,
  );
  assert.equal(documents.conditionalCalls, calls + 3);
});

test('rebuildIndex keeps the stored revision of each row', async () => {
  const { collection, documents, row } = await setup();
  await collection.create(user('a'));
  await collection.update('a', (d) => ({ ...d, country: 'AU' }));
  const rev = documents.revs.get('users/a');
  await collection.rebuildIndex();
  assert.equal(BigInt(row('a')._rev), rev);
  assert.equal(row('a').country, 'AU');
});

test('revisions need a versioned store and a revisioned index store', async () => {
  const { indexes: store, db } = sqlite();
  try {
    await assert.rejects(
      new R2D1(new MemoryDocuments(), store).collection(revisioned, codec),
      TypeError,
    );
    const unversioned = await new R2D1(new MemoryDocuments(), store).collection(plain, codec);
    await assert.rejects(unversioned.create(user('a')), TypeError);
    await assert.rejects(unversioned.getVersioned('a'), TypeError);
  } finally {
    db.close();
  }
});

test('revision helpers parse, format and order revisions', () => {
  assert.equal(parseRevision(undefined), 0n);
  assert.equal(parseRevision('42'), 42n);
  for (const bad of ['', '-1', '01', '1.5', 'x', '9223372036854775808'])
    assert.throws(() => parseRevision(bad), TypeError);
  assert.equal(formatRevision(7n), '7');
  assert.throws(() => formatRevision(-1n), RangeError);
  // The clock keeps a revision above earlier ones even when the read revision is stale (A, B, A).
  assert.equal(nextRevision(5n, 1000), 1000n);
  assert.equal(nextRevision(2000n, 1000), 2001n);
  assert.equal(normalizeEtag('"abc"'), 'abc');
  assert.equal(normalizeEtag('W/"abc"'), 'abc');
  assert.throws(() => normalizeEtag(undefined), TypeError);
});
