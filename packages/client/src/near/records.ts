import {
  normalizeAddress,
  type FieldType,
  type FieldValue,
  type RecordValue,
  type Scalar,
  type ScalarValue,
  type structuredResourceSchemas
} from '../indexed/types';

type NearResourceSchema = ReturnType<typeof structuredResourceSchemas>[number];
export type NearKey = readonly (ScalarValue | bigint)[];

function scalar(type: Scalar, raw: unknown, path: string): ScalarValue {
  if (type === 'bool' && typeof raw === 'boolean') return raw;
  if (type === 'address' && typeof raw === 'string') return normalizeAddress('near', raw);
  if (
    type !== 'bool' &&
    type !== 'address' &&
    typeof raw === 'string' &&
    /^(0|[1-9][0-9]*)$/.test(raw) &&
    raw.length <= 78 &&
    BigInt(raw) < 1n << BigInt(type.slice(1))
  ) {
    return raw;
  }
  throw new Error('Invalid NEAR field ' + path);
}

function decodeField(
  schema: NearResourceSchema,
  type: FieldType,
  raw: unknown,
  path: string
): FieldValue {
  if (typeof type === 'object') return fields(schema, type.fields, raw, path + '.');
  const limit = schema.limits?.[path];
  if (type === 'String') {
    if (
      typeof raw === 'string' &&
      !/[^\x00-\x7f]/u.test(raw) &&
      raw.length >= (limit?.minBytes ?? 0) &&
      raw.length <= (limit?.maxBytes ?? Infinity)
    )
      return raw;
  } else if (type === 'vector<u32>') {
    if (Array.isArray(raw) && raw.length <= (limit?.maxItems ?? Infinity))
      return raw.map((item) => scalar('u32', item, path));
  } else {
    return scalar(type, raw, path);
  }
  throw new Error('Invalid NEAR field ' + path);
}

function fields(
  schema: NearResourceSchema,
  layout: [string, FieldType][],
  raw: unknown,
  prefix: string
): RecordValue {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new Error('Invalid Dubhe NEAR record');
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== layout.length) throw new Error('Invalid Dubhe NEAR fields');
  return Object.fromEntries(
    layout.map(([name, type]) => {
      if (!Object.prototype.hasOwnProperty.call(value, name))
        throw new Error('Missing NEAR field ' + prefix + name);
      return [name, decodeField(schema, type, value[name], prefix + name)];
    })
  );
}

export function decodeNearRecord(schema: NearResourceSchema, raw: unknown): RecordValue {
  return fields(schema, schema.fields, raw, '');
}

export function decodeNearKey(schema: NearResourceSchema, raw: unknown) {
  if (!schema.keys || !Array.isArray(raw) || raw.length !== schema.keys.length)
    throw new Error('Invalid NEAR resource key arity');
  return schema.keys.map(([name, type], i) => scalar(type, raw[i], name));
}

export function nearKey(schema: NearResourceSchema, key?: NearKey) {
  if (!schema.keys && !key?.length) return undefined;
  return decodeNearKey(
    schema,
    key?.map((value) => (typeof value === 'bigint' ? value.toString() : value))
  );
}
