import { z, ZodError, type ZodType } from 'zod';
import { invalidRequest } from '../errors.js';

export function parse<T>(schema: ZodType<T>, value: unknown): T {
  try {
    return schema.parse(value ?? {});
  } catch (err) {
    if (err instanceof ZodError) {
      const issue = err.issues[0]!;
      const param = issue.path.join('.') || undefined;
      const message = issue.code === 'unrecognized_keys'
        ? `Received unknown parameter(s): ${issue.keys.join(', ')}`
        : `${param ? `${param}: ` : ''}${issue.message}`;
      throw invalidRequest(issue.code === 'unrecognized_keys' ? 'parameter_unknown' : 'parameter_invalid', message,
        issue.code === 'unrecognized_keys' ? issue.keys[0] : param);
    }
    throw err;
  }
}

export const listQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  starting_after: z.string().min(1).optional(),
});
