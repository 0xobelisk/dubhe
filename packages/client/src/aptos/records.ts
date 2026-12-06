import {
  normalizeAddress,
  type FieldType,
  type FieldValue,
  type RecordValue,
  type Scalar,
  type ScalarValue,
  type structuredResourceSchemas
} from '../indexed/types';

type AptosResourceSchema = ReturnType<typeof structuredResourceSchemas>[number];

function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid Dubhe Aptos record');
  }
  return raw as Record<string, unknown>;
}

function scalar(type: Scalar, raw: unknown, name: string): ScalarValue {
  if (type === 'bool' && typeof raw === 'boolean') return raw;
  if (type === 'address' && typeof raw === 'string') return normalizeAddress('aptos', raw);
  const text =
    (type === 'u8' || type === 'u32') && typeof raw === 'number' && Number.isSafeInteger(raw)
      ? String(raw)
      : raw;
  if (
    type !== 'bool' &&
    type !== 'address' &&
    typeof text === 'string' &&
    /^(0|[1-9][0-9]*)$/.test(text) &&
    text.length <= 78 &&
    BigInt(text) < 1n << BigInt(type.slice(1))
  )
    return text;
  throw new Error(`Invalid Aptos field ${name}`);
}

function field(
  schema: AptosResourceSchema,
  type: FieldType,
  raw: unknown,
  path: string
): FieldValue {
  if (typeof type === 'object') return fields(schema, type.fields, raw, path + '.');
  if (type === 'String') {
    const limit = schema.limits?.[path];
    if (
      typeof raw === 'string' &&
      !/[^\x00-\x7f]/u.test(raw) &&
      raw.length >= (limit?.minBytes ?? 0) &&
      raw.length <= (limit?.maxBytes ?? Infinity)
    )
      return raw;
  } else if (type === 'vector<u32>') {
    if (Array.isArray(raw) && raw.length <= (schema.limits?.[path]?.maxItems ?? Infinity)) {
      return raw.map((item) => scalar('u32', item, path));
    }
  } else return scalar(type, raw, path);
  throw new Error(`Invalid Aptos field ${path}`);
}

function fields(
  schema: AptosResourceSchema,
  layout: [string, FieldType][],
  raw: unknown,
  prefix = ''
): RecordValue {
  const data = object(raw);
  if (Object.keys(data).length !== layout.length) throw new Error('Invalid Dubhe Aptos fields');
  return Object.fromEntries(
    layout.map(([name, type]) => {
      const key = 'field_' + name;
      if (!Object.prototype.hasOwnProperty.call(data, key))
        throw new Error(`Missing Aptos field ${prefix}${name}`);
      return [name, field(schema, type, data[key], prefix + name)];
    })
  );
}

export function decodeAptosRecord(schema: AptosResourceSchema, raw: unknown): RecordValue {
  return fields(schema, schema.fields, raw);
}

export function decodeAptosKey(schema: AptosResourceSchema, raw: unknown) {
  const data = object(raw);
  const keys = schema.keys;
  if (!keys || Object.keys(data).length !== keys.length + 1 || typeof data.owner !== 'string') {
    throw new Error('Invalid Dubhe Aptos resource key');
  }
  return {
    owner: normalizeAddress('aptos', data.owner),
    key: keys.map(([name, type]) => scalar(type, data['field_' + name], name))
  };
}

export function normalizeAptosKey(
  schema: AptosResourceSchema,
  input?: readonly (ScalarValue | bigint)[]
) {
  if ((input?.length ?? 0) !== (schema.keys?.length ?? 0))
    throw new Error('Invalid Aptos resource key arity');
  return schema.keys?.map(([name, type], i) => {
    const value = input?.[i];
    return scalar(
      type,
      typeof value === 'bigint' && /^u\d+$/.test(type) ? value.toString() : value,
      name
    );
  });
}

export function aptosKeyArgs(schema: AptosResourceSchema, key?: readonly ScalarValue[]) {
  return (key ?? []).map((value, i) => {
    const type = schema.keys?.[i][1];
    return type === 'u8' || type === 'u32' ? Number(value) : value;
  });
}
