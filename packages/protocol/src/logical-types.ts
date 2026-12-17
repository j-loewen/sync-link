import { z } from 'zod';

/**
 * Database-neutral column types. Each dialect maps its native types to these; clients map them
 * to their local database's types. Part of the schema sent to devices, so it may only grow.
 */
export const logicalTypeSchema = z.union([
  /** Text with a maximum length (characters); without one it is `text`. */
  z.object({ kind: z.literal('string'), maxLength: z.number().int().positive() }),
  /** Exact number; precision/scale unknown when the database does not say. */
  z.object({
    kind: z.literal('decimal'),
    precision: z.number().int().positive().optional(),
    scale: z.number().int().nonnegative().optional(),
  }),
  z.object({
    kind: z.enum([
      /** Text of any length. */
      'text',
      /** 32-bit signed integer. */
      'int32',
      /** 64-bit signed integer (sent as a JSON number while it is a safe integer, else as a string). */
      'int64',
      /** Double-precision floating point. */
      'float',
      'bool',
      /** Calendar date without time, "YYYY-MM-DD". */
      'date',
      /** Date and time, ISO 8601. */
      'datetime',
      /** Time of day without date and zone, "HH:MM:SS[.fff]". */
      'time',
      /** UUID, lower-case text. */
      'guid',
      /** Bytes, base64 on the wire. */
      'binary',
    ]),
  }),
]);
export type LogicalType = z.infer<typeof logicalTypeSchema>;
export type LogicalTypeKind = LogicalType['kind'];

/** "string(50)", "decimal(10,2)", "int64" — for display and logs. */
export function formatLogicalType(t: LogicalType): string {
  if (t.kind === 'string') return `string(${t.maxLength})`;
  if (t.kind === 'decimal' && t.precision !== undefined) return `decimal(${t.precision}${t.scale !== undefined ? `,${t.scale}` : ''})`;
  return t.kind;
}
