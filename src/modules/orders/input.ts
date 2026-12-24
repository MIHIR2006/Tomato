import { z } from 'zod';
import { ORDER_STATUSES } from '../../db/schema.ts';
import { PointInput } from '../../lib/geo.ts';

/** The brief has no menu service, so an item without a price costs this. */
export const DEFAULT_ITEM_PRICE = 100;

export const toCents = (amount: number) => Math.round(amount * 100);

type Fields = Record<string, unknown>;

/** Runs `rename` on plain objects only; anything else goes on to fail validation. */
const aliases = (rename: (o: Fields) => Fields) => (v: unknown) =>
  v && typeof v === 'object' && !Array.isArray(v) ? rename(v as Fields) : v;

/** First key that is present. An explicit null counts as present, so it is rejected rather than defaulted. */
const first = (o: Fields, ...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined);

// Postgres refuses NUL in text and lone surrogates in jsonb; answer 400 instead of failing the insert.
const cleanText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0') && s.isWellFormed(), 'Contains invalid characters');

const Price = z
  .number()
  .min(0)
  .max(100_000)
  .refine((p) => Math.abs(p * 100 - Math.round(p * 100)) < 1e-6, 'At most 2 decimals');

const ItemInput = z.preprocess(
  aliases((o) => {
    const id = first(o, 'item_id', 'id', 'menu_item_id');
    return {
      name: o.name !== undefined ? o.name : Number.isSafeInteger(id) ? String(id) : id,
      quantity: first(o, 'quantity', 'qty'),
      price: first(o, 'price', 'unit_price'),
    };
  }),
  z.object({
    name: cleanText(200),
    quantity: z.number().int().min(1).max(50).default(1),
    price: Price.default(DEFAULT_ITEM_PRICE),
  }),
);

export const CreateOrderBody = z.preprocess(
  aliases((o) => {
    // `delivery_address` is either the drop point itself or just the street text next to it.
    const textOnly = typeof o.delivery_address === 'string';
    return {
      restaurant_id: first(o, 'restaurant_id', 'restaurantId'),
      items: o.items,
      dropoff: first(o, 'dropoff', 'drop', 'delivery_location', ...(textOnly ? [] : ['delivery_address']), 'location'),
      delivery_address: textOnly ? o.delivery_address : undefined,
    };
  }),
  z.object({
    restaurant_id: z.uuid().toLowerCase(),
    items: z.array(ItemInput).min(1).max(50),
    dropoff: PointInput.and(z.object({ address: cleanText(500).optional() })).optional(),
    delivery_address: cleanText(500).optional(),
  }),
);
export type CreateOrderBody = z.output<typeof CreateOrderBody>;

/** Any case, and the American spelling of CANCELLED. */
export const StatusInput = z.preprocess((v) => {
  if (typeof v !== 'string') return v;
  const status = v.trim().toUpperCase();
  return status === 'CANCELED' ? 'CANCELLED' : status;
}, z.enum(ORDER_STATUSES));

export const ChangeStatusBody = z.object({
  status: StatusInput,
  reason: cleanText(500).optional(),
});

export const ListOrdersQuery = z.object({
  status: StatusInput.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type ListOrdersQuery = z.output<typeof ListOrdersQuery>;
