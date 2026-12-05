/** R2 custom metadata key that holds the document revision. */
export const REVISION_METADATA_KEY = 'r2d1-rev';
const MAX_LONG = (1n << 63n) - 1n;

/** Missing metadata means a legacy object with revision 0. */
export function parseRevision(value: string | undefined): bigint {
  if (value === undefined) return 0n;
  if (!/^(0|[1-9]\d{0,18})$/.test(value)) throw new TypeError('invalid r2d1-rev metadata');
  const rev = BigInt(value);
  if (rev > MAX_LONG) throw new TypeError('invalid r2d1-rev metadata');
  return rev;
}
export function formatRevision(rev: bigint): string {
  if (rev < 0n || rev > MAX_LONG) throw new RangeError('revision must be a non-negative long');
  return rev.toString();
}
/** `max(readRev + 1, now)` stays above every earlier revision, also after A, B, A content cycles. */
export function nextRevision(readRev: bigint, now: number = Date.now()): bigint {
  const clock = BigInt(Math.max(0, Math.trunc(now)));
  const next = readRev + 1n;
  return next > clock ? next : clock;
}
/** Versions are R2 etags without quotes or a weak prefix, so both adapters agree. */
export function normalizeEtag(etag: unknown): string {
  if (typeof etag !== 'string') throw new TypeError('R2 returned no etag');
  const value = etag.replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
  if (!value) throw new TypeError('R2 returned an empty etag');
  return value;
}
