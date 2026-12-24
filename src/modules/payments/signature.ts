import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureResult = 'ok' | 'invalid' | 'stale';

const digest = (rawBody: Buffer | string, secret: string, t: string): Buffer =>
  createHmac('sha256', secret).update(`${t}.`).update(rawBody).digest();

/** X-Signature value: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. */
export function signPayload(rawBody: Buffer | string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${digest(rawBody, secret, String(t)).toString('hex')}`;
}

export function verifySignature(input: {
  header: string | undefined;
  rawBody: Buffer | string;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}): SignatureResult {
  let t: string | undefined;
  const candidates: string[] = [];
  for (const part of (input.header ?? '').split(',')) {
    const eq = part.indexOf('=');
    if (eq < 0) return 'invalid';
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't') {
      if (t !== undefined) return 'invalid';
      t = value;
    } else if (key === 'v1') {
      candidates.push(value);
    }
  }
  if (t === undefined || !/^\d{1,12}$/.test(t) || candidates.length === 0) return 'invalid';

  const expected = digest(input.rawBody, input.secret, t);
  // The regex guarantees 32 bytes, so timingSafeEqual cannot throw on length.
  const matches = candidates.some((v) => /^[0-9a-fA-F]{64}$/.test(v) && timingSafeEqual(Buffer.from(v, 'hex'), expected));
  if (!matches) return 'invalid';

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  return Math.abs(now - Number(t)) > input.toleranceSeconds ? 'stale' : 'ok';
}
