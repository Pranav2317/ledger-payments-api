import { randomBytes } from 'node:crypto';

export type IdPrefix = 'pi' | 're' | 'evt' | 'we' | 'whd' | 'je' | 'req' | 'whsec';

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${randomBytes(12).toString('base64url')}`;
}
