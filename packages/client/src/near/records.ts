import { normalizeAddress, type RecordValue, type resourceSchemas } from '../indexed/types';

export type NearResourceSchema = ReturnType<typeof resourceSchemas>[number];

export function decodeNearRecord(schema: NearResourceSchema, raw: unknown): RecordValue {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid Dubhe NEAR record');
  }
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== schema.fields.length)
    throw new Error('Invalid Dubhe NEAR fields');
  return Object.fromEntries(
    schema.fields.map(([name, type]) => {
      if (!Object.prototype.hasOwnProperty.call(value, name))
        throw new Error(`Missing NEAR field ${name}`);
      const field = value[name];
      if (type === 'bool' && typeof field === 'boolean') return [name, field];
      if (type === 'address' && typeof field === 'string')
        return [name, normalizeAddress('near', field)];
      if (
        type !== 'bool' &&
        type !== 'address' &&
        typeof field === 'string' &&
        /^(0|[1-9][0-9]*)$/.test(field) &&
        field.length <= 78 &&
        BigInt(field) < 1n << BigInt(type.slice(1))
      ) {
        return [name, field];
      }
      throw new Error(`Invalid NEAR field ${name}`);
    })
  );
}
