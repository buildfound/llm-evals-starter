import { z } from 'zod';

/** Add application output contracts here. jsonSchema checks refer to these names. */
export const schemas: Record<string, z.ZodType> = {
  supportTicket: z.strictObject({ category: z.enum(['billing', 'technical', 'account', 'other']) }),
  invoice: z.strictObject({
    vendor: z.string().min(1),
    invoiceNumber: z.string().min(1),
    total: z.number().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/),
  }),
};
