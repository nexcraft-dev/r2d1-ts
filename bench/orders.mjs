// Measures one query workload. It does not optimize anything.
// Run: npm run build && node bench/orders.mjs
// It runs the Worker in local Miniflare, so latency shows library overhead, not Cloudflare network time.
import { Miniflare } from 'miniflare';
import { build } from 'esbuild';

const DOCUMENTS = 300;
const PAGE = 100;
const source = `
import { R2D1, defineSchema, StoredDocument } from './dist/index.js';
import { WorkersR2DocumentStore, WorkersD1IndexStore } from './dist/workers/index.js';

// The library allows five indexed fields at most (Java contract), so this uses five, not six.
const schema = defineSchema({
  collection: 'orders',
  id: 'id',
  indexes: { status: 'string', createdAt: 'long', customer: 'string', total: 'double', express: 'boolean' },
  revisions: true,
});
const codec = {
  serialize: (v) => new StoredDocument(new TextEncoder().encode(JSON.stringify({ ...v, createdAt: v.createdAt.toString() }))),
  deserialize: (d) => { const v = JSON.parse(new TextDecoder().decode(d.content())); return { ...v, createdAt: BigInt(v.createdAt) }; },
};
// Counts every binding call. Each call is one subrequest in a Worker.
function counted(target, counter) {
  return new Proxy(target, {
    get(object, name) {
      const value = Reflect.get(object, name);
      if (typeof value !== 'function') return value;
      return (...args) => { counter[name] = (counter[name] ?? 0) + 1; return value.apply(object, args); };
    },
  });
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const r2 = {}; const d1 = {};
    const bucket = counted(env.BUCKET, r2);
    const db = counted(env.DB, d1);
    const open = async () => new R2D1(new WorkersR2DocumentStore(bucket), new WorkersD1IndexStore(db)).collection(schema, codec, { hydrationConcurrency: 16 });
    if (url.pathname === '/seed') {
      const orders = await open();
      const n = Number(url.searchParams.get('n'));
      const statuses = ['accepted', 'preparing'];
      for (let i = 0; i < n; i++)
        await orders.create({ id: 'o' + String(i).padStart(4, '0'), status: statuses[i % 2], createdAt: BigInt(1700000000 + i * 60), customer: 'c' + (i % 25), total: 10 + (i % 40) * 1.5, express: i % 7 === 0, note: 'x'.repeat(200) });
      return Response.json({ seeded: n });
    }
    if (url.pathname === '/query') {
      const orders = await open();
      // Counters start after the collection opened (schema checks), so the open cost is reported apart.
      const openR2 = { ...r2 }; const openD1 = { ...d1 };
      for (const k of Object.keys(r2)) delete r2[k];
      for (const k of Object.keys(d1)) delete d1[k];
      const pages = [];
      let cursor;
      const started = performance.now();
      do {
        const t = performance.now();
        const before = { r2: { ...r2 }, d1: { ...d1 } };
        let query = orders.query().where('status').eq('accepted').where('createdAt').gte(1700000000n).where('createdAt').lt(1700000000n + 300n * 60n).sortBy('createdAt', 'DESC').limit(Number(url.searchParams.get('limit')));
        if (cursor) query = query.after(cursor);
        const page = await query.fetch();
        pages.push({ items: page.items.length, ms: performance.now() - t,
          r2Get: (r2.get ?? 0) - (before.r2.get ?? 0), d1Query: (d1.prepare ?? 0) - (before.d1.prepare ?? 0) });
        cursor = page.nextCursor;
      } while (cursor);
      return Response.json({ pages, totalMs: performance.now() - started, r2, d1, open: { r2: openR2, d1: openD1 } });
    }
    return new Response('not found', { status: 404 });
  },
};`;

const bundle = await build({
  stdin: { contents: source, resolveDir: process.cwd(), loader: 'js' },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false,
});
const mf = new Miniflare({
  modules: true,
  script: bundle.outputFiles[0].text,
  compatibilityDate: '2026-07-30',
  r2Buckets: ['BUCKET'],
  d1Databases: ['DB'],
});
const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];
try {
  const seedStart = performance.now();
  await (await mf.dispatchFetch(`https://bench/seed?n=${DOCUMENTS}`)).json();
  console.log(`seeded ${DOCUMENTS} documents in ${(performance.now() - seedStart).toFixed(0)} ms`);
  for (const limit of [PAGE, 20]) {
    const runs = [];
    for (let i = 0; i < 10; i++) {
      const response = await mf.dispatchFetch(`https://bench/query?limit=${limit}`);
      runs.push(await response.json());
    }
    const first = runs[0];
    const pageMs = runs.flatMap((r) => r.pages.map((p) => p.ms));
    console.log(
      `\nquery: status = accepted AND createdAt in range, sort createdAt DESC, limit ${limit}`,
    );
    console.log(
      `  matching documents: ${first.pages.reduce((n, p) => n + p.items, 0)} in ${first.pages.length} page(s)`,
    );
    console.log(
      `  per page: ${first.pages.map((p) => `${p.items} items (${p.r2Get} R2 GET + ${p.d1Query} D1 query)`).join('; ')}`,
    );
    console.log(
      `  page latency ms: p50 ${percentile(pageMs, 0.5).toFixed(1)}, p95 ${percentile(pageMs, 0.95).toFixed(1)}, max ${Math.max(...pageMs).toFixed(1)} (${pageMs.length} samples)`,
    );
    console.log(
      `  whole paging loop ms: median ${percentile(
        runs.map((r) => r.totalMs),
        0.5,
      ).toFixed(1)}`,
    );
    console.log(
      `  subrequests in one invocation: R2 ${JSON.stringify(first.r2)}, D1 ${JSON.stringify(first.d1)}, total ${Object.values(
        first.r2,
      )
        .concat(Object.values(first.d1))
        .reduce((a, b) => a + b, 0)}`,
    );
    console.log(
      `  collection open (schema checks), before the query: R2 ${JSON.stringify(first.open.r2)}, D1 ${JSON.stringify(first.open.d1)}`,
    );
  }
  console.log(
    '\nWorkers limits: 50 subrequests per invocation on the Free plan, 1000 on Paid (check current Cloudflare limits).',
  );
} finally {
  await mf.dispose();
}
