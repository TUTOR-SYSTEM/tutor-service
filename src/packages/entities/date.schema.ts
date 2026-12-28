import { z } from 'zod';

/** `z.coerce.date()` turns `null` into 1970-01-01; this rejects it instead. */
export const nonNullDate = (message?: string) =>
  z.preprocess(
    (value) => (value === null ? Number.NaN : value),
    z.coerce.date(message ? { message } : undefined),
  );
