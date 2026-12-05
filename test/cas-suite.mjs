import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

/**
 * Concurrency checks that run against the CAS fixture Worker. Local Miniflare and a deployed
 * Worker on real R2 and D1 use the same checks.
 * `call(path, body?)` resolves `{ status, body }` and never throws on an HTTP error status.
 */
export async function runCasSuite(call) {
  const run = randomUUID().slice(0, 8);
  const order = (id, status = 'new', rank = '0') => ({
    id: `${run}-${id}`,
    status,
    rank,
    note: id,
  });
  const q = (id) => `id=${encodeURIComponent(`${run}-${id}`)}`;
  const ok = async (path, body) => {
    const response = await call(path, body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  await ok(`/get?${q('warmup')}`);

  // 1. Fifty conditional puts with one version: one winner, 49 ConflictError.
  const created = await ok('/create', order('cas'));
  assert.match(created.version, /^[0-9a-f]+$/);
  const results = await Promise.all(
    Array.from({ length: 50 }, (_, i) =>
      call(`/put-if?version=${created.version}`, order('cas', `s${i}`)),
    ),
  );
  assert.equal(results.filter((r) => r.status === 200).length, 1);
  const losers = results.filter((r) => r.status !== 200);
  assert.equal(losers.length, 49);
  assert.ok(
    losers.every((r) => r.body.name === 'ConflictError'),
    JSON.stringify(losers[0]),
  );
  const winner = results.find((r) => r.status === 200);
  const read = await ok(`/get?${q('cas')}`);
  assert.equal(read.version, winner.body.version);
  const indexed = await ok(`/query?status=${read.document.status}`);
  assert.ok(indexed.items.some((item) => item.id === `${run}-cas`));
  // The losers' statuses must not appear in the index.
  for (const r of ['s0', 's1', 's2', 's3']) {
    if (r === read.document.status) continue;
    const page = await ok(`/query?status=${r}`);
    assert.ok(!page.items.some((item) => item.id === `${run}-cas`), r);
  }

  // 2. Fifty concurrent update() calls on a counter: no lost update.
  await ok('/create', order('counter', 'count', '0'));
  const increments = await Promise.all(
    Array.from({ length: 50 }, () => call(`/incr?${q('counter')}&attempts=200`)),
  );
  const failed = increments.filter((r) => r.status !== 200);
  assert.deepEqual(
    failed.map((r) => r.body),
    [],
    'increments failed',
  );
  assert.equal((await ok(`/get?${q('counter')}`)).document.rank, '50');
  const counted = await ok('/query?status=count');
  assert.equal(counted.items.find((i) => i.id === `${run}-counter`).rank, '50');

  // 3. Twenty concurrent create() calls: one winner.
  const creates = await Promise.all(
    Array.from({ length: 20 }, (_, i) => call('/create', order('once', `c${i}`))),
  );
  assert.equal(creates.filter((r) => r.status === 200).length, 1);
  assert.ok(
    creates.filter((r) => r.status !== 200).every((r) => r.body.name === 'AlreadyExistsError'),
  );

  // 4. A damaged index row is repaired by reindex(id), twice without harm.
  await ok('/create', order('repair', 'broken'));
  await ok(`/_drop-row?${q('repair')}`);
  assert.ok(!(await ok('/query?status=broken')).items.some((i) => i.id === `${run}-repair`));
  assert.equal((await ok(`/reindex?${q('repair')}`)).result, 'REINDEXED');
  assert.equal((await ok(`/reindex?${q('repair')}`)).result, 'REINDEXED');
  assert.ok((await ok('/query?status=broken')).items.some((i) => i.id === `${run}-repair`));

  // 5. reindex of a deleted object removes the row.
  await ok('/create', order('gone', 'gone'));
  await ok(`/_drop-object?${q('gone')}`);
  // A stale row fails the whole page by design. reindex removes it.
  assert.equal((await call('/query?status=gone')).body.name, 'InconsistentStateError');
  assert.equal((await ok(`/reindex?${q('gone')}`)).result, 'REMOVED');
  assert.equal((await ok(`/reindex?${q('gone')}`)).result, 'NOOP');
  assert.ok(!(await ok('/query?status=gone')).items.some((i) => i.id === `${run}-gone`));

  // 6. A plain put keeps working next to CAS writes and gets a new version.
  const before = await ok(`/get?${q('cas')}`);
  await ok('/put', order('cas', 'plain'));
  const after = await ok(`/get?${q('cas')}`);
  assert.notEqual(after.version, before.version);
  assert.ok((await ok('/query?status=plain')).items.some((i) => i.id === `${run}-cas`));
  const stale = await call(`/put-if?version=${before.version}`, order('cas', 'stale'));
  assert.equal(stale.body.name, 'ConflictError');
  return { run, ids: ['cas', 'counter', 'once', 'repair', 'gone'].map((n) => `${run}-${n}`) };
}
