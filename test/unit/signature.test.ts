import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from '../../src/modules/payments/signature.ts';

const secret = 'whsec_aiopen_r2_test';
const body = '{"id":"evt_1","type":"payment.succeeded"}';
const now = 1_800_000_000;
const hex = (t: number | string, raw = body, key = secret) => createHmac('sha256', key).update(`${t}.${raw}`).digest('hex');
const check = (header: string | undefined, rawBody: string = body) =>
  verifySignature({ header, rawBody, secret, toleranceSeconds: 300, nowSeconds: now });

describe('verifySignature', () => {
  it('accepts the documented format', () => {
    expect(check(`t=${now},v1=${hex(now)}`)).toBe('ok');
    expect(check(signPayload(body, secret, now))).toBe('ok');
    expect(check(signPayload(Buffer.from(body), secret, now))).toBe('ok');
  });

  it('accepts uppercase hex and any matching v1 among several', () => {
    expect(check(`t=${now},v1=${hex(now).toUpperCase()}`)).toBe('ok');
    expect(check(`t=${now},v1=${'0'.repeat(64)},v1=${hex(now)}`)).toBe('ok');
    expect(check(`t=${now}, v1=abc, v1=${hex(now)}, v0=zzz`)).toBe('ok');
  });

  it('rejects a wrong secret, a changed body and a changed timestamp', () => {
    expect(check(signPayload(body, 'whsec_other', now))).toBe('invalid');
    expect(check(signPayload(body, secret, now), `${body} `)).toBe('invalid');
    expect(check(`t=${now + 1},v1=${hex(now)}`)).toBe('invalid');
  });

  it.each([
    undefined,
    '',
    'garbage',
    `v1=${hex(now)}`,
    `t=${now}`,
    `t=abc,v1=${hex('abc')}`,
    `t=${now},v1=`,
    `t=${now},v1=abcd`,
    `t=${now},v1=${'g'.repeat(64)}`,
    `t=${now},v1=${hex(now)}00`,
    `t=${now},t=${now},v1=${hex(now)}`,
  ])('rejects the malformed header %s', (header) => {
    expect(check(header)).toBe('invalid');
  });

  it('allows the tolerance in both directions and no more', () => {
    expect(check(signPayload(body, secret, now - 300))).toBe('ok');
    expect(check(signPayload(body, secret, now + 300))).toBe('ok');
    expect(check(signPayload(body, secret, now - 301))).toBe('stale');
    expect(check(signPayload(body, secret, now + 301))).toBe('stale');
  });
});
