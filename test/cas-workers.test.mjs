import test from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';
import { runCasSuite } from './cas-suite.mjs';

test('Workerd R2/D1 bindings give atomic CAS, create-once, update and reindex', async () => {
  const bundle = await build({
    entryPoints: ['test/fixtures/cas-worker.ts'],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    metafile: true,
  });
  assert.ok(Object.keys(bundle.metafile.inputs).every((path) => !path.includes('node_modules')));
  const mf = new Miniflare({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: '2026-07-30',
    r2Buckets: ['BUCKET'],
    d1Databases: ['DB'],
  });
  try {
    const call = async (path, body) => {
      const response = await mf.dispatchFetch('https://test' + path, {
        method: body === undefined ? 'GET' : 'POST',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    const { run, ids } = await runCasSuite(call);
    // The revision is stored in R2 custom metadata and mirrored in the D1 `_rev` column.
    const bucket = await mf.getR2Bucket('BUCKET');
    const db = await mf.getD1Database('DB');
    const head = await bucket.head(`orders/${run}-counter`);
    assert.match(head.customMetadata['r2d1-rev'], /^[1-9]\d+$/);
    const row = await db
      .prepare('SELECT _rev, typeof(_rev) AS t FROM orders WHERE document_id = ?')
      .bind(`${run}-counter`)
      .first();
    assert.equal(row.t, 'integer');
    assert.equal(String(row._rev), head.customMetadata['r2d1-rev']);
    assert.ok(ids.length > 0);
    assert.deepEqual(
      (await db.prepare('PRAGMA table_info(orders)').all()).results.map((r) => [r.name, r.type]),
      [
        ['document_id', 'TEXT'],
        ['rank', 'INTEGER'],
        ['status', 'TEXT'],
        ['_rev', 'INTEGER'],
      ],
    );
  } finally {
    await mf.dispose();
  }
});
