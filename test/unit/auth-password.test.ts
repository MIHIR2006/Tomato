import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../../src/modules/auth/service.ts';

describe('password hashing', () => {
  it('salts each hash and verifies only the right password', async () => {
    const [a, b] = await Promise.all([hashPassword('s3cret-pass'), hashPassword('s3cret-pass')]);
    expect(a).not.toBe(b);
    expect(await verifyPassword('s3cret-pass', a)).toBe(true);
    expect(await verifyPassword('other-pass', a)).toBe(false);
    expect(await verifyPassword('s3cret-pass', '')).toBe(false);
  });
});
