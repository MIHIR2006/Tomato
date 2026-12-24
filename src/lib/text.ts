import { z } from 'zod';

/** Trimmed text Postgres can store: it refuses NUL in text and lone surrogates in jsonb. */
export const cleanText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !s.includes('\0') && s.isWellFormed(), 'Contains invalid characters');
