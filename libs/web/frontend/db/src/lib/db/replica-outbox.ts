import { z } from 'zod';
import { deviceActionSchema, syncWriteSchema } from '@visomi-stack/shared-db';

const currentOutbox = z.strictObject({
  value: syncWriteSchema,
  seen: z.boolean(),
  draft: z.boolean().optional(),
  needsRebase: z.literal(true).optional(),
});
const legacyOutbox = currentOutbox.extend({
  value: syncWriteSchema.extend({ authorization: deviceActionSchema.omit({ target: true }) }),
});

export const outboxSchema = z.union([
  currentOutbox,
  legacyOutbox.transform(({ value, ...entry }) => ({
    ...entry,
    value: { ...value, authorization: { ...value.authorization, target: value.envelope.context.target } },
    // A legacy proof requires exact acknowledgment in history or explicit resolution.
    ...(entry.seen ? {} : { needsRebase: true as const }),
  })),
]);
