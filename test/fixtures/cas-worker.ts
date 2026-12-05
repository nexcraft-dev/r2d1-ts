import { R2D1, defineSchema, StoredDocument } from '../../src/index.js';
import type { DocumentCodec } from '../../src/index.js';
import { WorkersR2DocumentStore, WorkersD1IndexStore } from '../../src/workers/index.js';
import type { R2BucketBinding, D1DatabaseBinding } from '../../src/workers/index.js';

interface Order {
  id: string;
  status: string;
  rank: bigint;
  note: string;
}
const collectionName = 'orders';
const schema = defineSchema<Order>({
  collection: collectionName,
  id: 'id',
  indexes: { status: 'string', rank: 'long' },
  revisions: true,
});
const codec: DocumentCodec<Order> = {
  serialize(value) {
    return new StoredDocument(
      new TextEncoder().encode(JSON.stringify({ ...value, rank: value.rank.toString() })),
    );
  },
  deserialize(document) {
    const value = JSON.parse(new TextDecoder().decode(document.content())) as {
      id: string;
      status: string;
      rank: string;
      note: string;
    };
    return { ...value, rank: BigInt(value.rank) };
  },
};
interface Env {
  BUCKET: R2BucketBinding;
  DB: D1DatabaseBinding;
}
type Body = { id: string; status: string; rank: string; note: string };
const toOrder = (value: Body): Order => ({ ...value, rank: BigInt(value.rank) });
const json = (value: unknown, status = 200): Response =>
  new Response(
    JSON.stringify(value ?? null, (_, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
    { status, headers: { 'Content-Type': 'application/json' } },
  );

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const id = url.searchParams.get('id') ?? '';
    const collection = await new R2D1(
      new WorkersR2DocumentStore(env.BUCKET),
      new WorkersD1IndexStore(env.DB),
    ).collection(schema, codec);
    try {
      switch (url.pathname) {
        case '/create':
          return json(await collection.create(toOrder((await request.json()) as Body)));
        case '/put':
          await collection.put(toOrder((await request.json()) as Body));
          return json({ ok: true });
        case '/put-if':
          return json(
            await collection.put(toOrder((await request.json()) as Body), {
              ifVersion: url.searchParams.get('version') ?? '',
            }),
          );
        case '/get':
          return json(await collection.getVersioned(id));
        case '/incr':
          return json(
            await collection.update(id, (d) => ({ ...d, rank: d.rank + 1n }), {
              maxAttempts: Number(url.searchParams.get('attempts') ?? '5'),
            }),
          );
        case '/reindex':
          return json({ result: await collection.reindex(id) });
        case '/delete':
          await collection.delete(id);
          return json({ ok: true });
        case '/query': {
          const page = await collection
            .query()
            .where('status')
            .eq(url.searchParams.get('status') ?? '')
            .limit(100)
            .fetch();
          return json(page);
        }
        // Test-only hooks that damage one side, so reindex has something to repair.
        case '/_drop-row':
          await env.DB.prepare(`DELETE FROM ${collectionName} WHERE document_id = ?1`)
            .bind(id)
            .all();
          return json({ ok: true });
        case '/_drop-object':
          await env.BUCKET.delete(`${collectionName}/${encodeURIComponent(id)}`);
          return json({ ok: true });
        default:
          return json({ name: 'NotFound', message: url.pathname }, 404);
      }
    } catch (error) {
      return json({ name: (error as Error).name, message: (error as Error).message }, 500);
    }
  },
};
