import { normalizeAddress, type RecordValue, type resourceSchemas } from '../indexed/types';

type AptosResourceSchema = ReturnType<typeof resourceSchemas>[number];

export function decodeAptosRecord(schema: AptosResourceSchema, raw: unknown): RecordValue {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid Dubhe Aptos record');
  }
  const fields = raw as Record<string, unknown>;
  if (Object.keys(fields).length !== schema.fields.length)
    throw new Error('Invalid Dubhe Aptos fields');
  return Object.fromEntries(
    schema.fields.map(([name, type]) => {
      const key = `field_${name}`;
      if (!Object.prototype.hasOwnProperty.call(fields, key))
        throw new Error(`Missing Aptos field ${name}`);
      const field = fields[key];
      if (type === 'bool' && typeof field === 'boolean') return [name, field];
      if (type === 'address' && typeof field === 'string')
        return [name, normalizeAddress('aptos', field)];
      const scalar =
        (type === 'u8' || type === 'u32') &&
        typeof field === 'number' &&
        Number.isSafeInteger(field)
          ? String(field)
          : field;
      if (
        type !== 'bool' &&
        type !== 'address' &&
        typeof scalar === 'string' &&
        /^(0|[1-9][0-9]*)$/.test(scalar) &&
        scalar.length <= 78 &&
        BigInt(scalar) < 1n << BigInt(type.slice(1))
      ) {
        return [name, scalar];
      }
      throw new Error(`Invalid Aptos field ${name}`);
    })
  );
}
