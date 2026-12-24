import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { config } from '../../config.ts';
import { db } from '../../db/client.ts';
import { riders, users, type UserRow } from '../../db/schema.ts';
import { AppError, conflict } from '../../lib/errors.ts';

const KEY_LENGTH = 64;

const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, (err, key) => (err ? reject(err) : resolve(key)));
  });

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(password, salt)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  const expected = Buffer.from(hash ?? '', 'hex');
  const actual = await derive(password, Buffer.from(salt ?? '', 'hex'));
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

// Checked when there is no real hash, so an unknown email takes as long as a wrong password.
const dummyHash = hashPassword(randomBytes(16).toString('hex'));

export async function registerUser(input: {
  role: 'customer' | 'restaurant' | 'rider';
  name: string;
  email: string;
  password: string;
  lat?: number | undefined;
  lng?: number | undefined;
  capacity?: number | undefined;
}): Promise<UserRow> {
  const passwordHash = await hashPassword(input.password);
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ role: input.role, name: input.name, email: input.email, passwordHash, lat: input.lat, lng: input.lng })
      .onConflictDoNothing({ target: users.email })
      .returning();
    if (!user) throw conflict('EMAIL_TAKEN', 'This email is already registered');
    if (user.role === 'rider') await tx.insert(riders).values({ id: user.id, capacity: input.capacity ?? 2 });
    return user;
  });
}

export async function authenticate(email: string, password: string): Promise<UserRow> {
  const [user] = await db.select().from(users).where(eq(users.email, email));
  const valid = await verifyPassword(password, user?.passwordHash ?? (await dummyHash));
  if (!user?.passwordHash || !valid) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is wrong');
  return user;
}

export async function findUser(id: string): Promise<UserRow | undefined> {
  const [user] = await db.select().from(users).where(eq(users.id, id));
  return user;
}

/** Creates or updates the admin from ADMIN_EMAIL / ADMIN_PASSWORD; no-op when unset. */
export async function seedAdmin(): Promise<void> {
  if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return;
  const email = config.ADMIN_EMAIL.trim().toLowerCase();
  const passwordHash = await hashPassword(config.ADMIN_PASSWORD);
  await db
    .insert(users)
    .values({ role: 'admin', name: 'Admin', email, passwordHash })
    .onConflictDoUpdate({ target: users.email, set: { role: 'admin', passwordHash } });
}
