import { Address, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import {
  normalizeAddress,
  type FieldType,
  type FieldValue,
  type RecordValue,
  type Scalar,
  type ScalarValue,
  type structuredResourceSchemas
} from '../indexed/types';

export type StellarResourceSchema = ReturnType<typeof structuredResourceSchemas>[number];
export type StellarKey = readonly (ScalarValue | bigint)[];

function unsigned(type: Scalar, value: unknown): bigint {
  if (
    typeof value !== 'bigint' &&
    (typeof value !== 'string' || value.length > 78 || !/^(0|[1-9][0-9]*)$/.test(value))
  )
    throw new Error('Invalid Stellar unsigned integer');
  const integer = BigInt(value);
  if (integer < 0 || integer >= 1n << BigInt(type.slice(1)))
    throw new Error('Stellar unsigned integer out of range');
  return integer;
}

function encodeScalar(type: Scalar, value: unknown): xdr.ScVal {
  if (type === 'address' && typeof value === 'string')
    return Address.fromString(normalizeAddress('stellar', value)).toScVal();
  if (type === 'bool' && typeof value === 'boolean') return xdr.ScVal.scvBool(value);
  if (type === 'address' || type === 'bool') throw new Error('Invalid Stellar ' + type);
  const integer = unsigned(type, value);
  if (type === 'u8' || type === 'u32') return xdr.ScVal.scvU32(Number(integer));
  return nativeToScVal(integer, { type });
}

function decodeScalar(type: Scalar, field: xdr.ScVal, name: string): ScalarValue {
  const repr = type === 'u8' ? 'u32' : type;
  if (field.type !== 'scv' + repr[0].toUpperCase() + repr.slice(1))
    throw new Error('Invalid Stellar field ' + name);
  if (type === 'address') return normalizeAddress('stellar', Address.fromScVal(field).toString());
  if (type === 'bool') return scValToNative(field) as boolean;
  return unsigned(type, String(scValToNative(field))).toString();
}

export function encodeStellarKey(schema: StellarResourceSchema, key?: StellarKey) {
  if ((key?.length ?? 0) !== (schema.keys?.length ?? 0))
    throw new Error('Invalid Stellar key arity');
  return (
    schema.keys && xdr.ScVal.scvVec(schema.keys.map(([, type], i) => encodeScalar(type, key![i])))
  );
}

export function decodeStellarKey(schema: StellarResourceSchema, encoded: xdr.ScVal) {
  if (encoded.type !== 'scvVec' || !schema.keys || encoded.vec?.length !== schema.keys.length)
    throw new Error('Invalid Dubhe Stellar key');
  return schema.keys.map(([name, type], i) => decodeScalar(type, encoded.vec![i], name));
}

export function resourceKey(
  contract: string,
  schema: StellarResourceSchema,
  owner?: string,
  input?: StellarKey
) {
  if (schema.global === (owner !== undefined))
    throw new Error('Invalid owner for Stellar resource');
  const key = encodeStellarKey(schema, input);
  const parts: xdr.ScVal[] = [
    xdr.ScVal.scvSymbol(key ? 'dubhe2' : 'dubhe'),
    xdr.ScVal.scvSymbol(schema.name)
  ];
  if (owner !== undefined)
    parts.push(Address.fromString(normalizeAddress('stellar', owner)).toScVal());
  if (key) parts.push(key);
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvVec(parts),
      durability: xdr.ContractDataDurability.persistent
    })
  );
}

type Layout = [string, FieldType][];

function validString(schema: StellarResourceSchema, value: unknown, path: string): string {
  const bounds = schema.limits?.[path];
  if (
    typeof value !== 'string' ||
    /[^\x00-\x7f]/u.test(value) ||
    value.length < (bounds?.minBytes ?? 0) ||
    value.length > (bounds?.maxBytes ?? Infinity)
  )
    throw new Error('Invalid Stellar string at ' + path);
  return value;
}

function vector<T>(schema: StellarResourceSchema, value: unknown, path: string): T[] {
  if (!Array.isArray(value) || value.length > (schema.limits?.[path]?.maxItems ?? Infinity))
    throw new Error('Invalid Stellar vector at ' + path);
  return value;
}

function decodeField(
  schema: StellarResourceSchema,
  type: FieldType,
  field: xdr.ScVal,
  path: string
): FieldValue {
  if (typeof type === 'object') return decodeFields(schema, type.fields, field, path + '.');
  if (type === 'String') {
    if (field.type !== 'scvString') throw new Error('Invalid Stellar field ' + path);
    const value = field.str.toStringStrict();
    return validString(schema, value, path);
  }
  if (type === 'vector<u32>') {
    if (field.type !== 'scvVec') throw new Error('Invalid Stellar field ' + path);
    return vector<xdr.ScVal>(schema, field.vec, path).map((val) => decodeScalar('u32', val, path));
  }
  return decodeScalar(type, field, path);
}

function decodeFields(
  schema: StellarResourceSchema,
  layout: Layout,
  value: xdr.ScVal,
  prefix: string
): RecordValue {
  if (value.type !== 'scvMap') throw new Error('Invalid Dubhe Stellar record');
  const raw = value.map ?? [];
  const fields = new Map(
    raw.map(({ key, val }) => {
      if (key.type !== 'scvSymbol') throw new Error('Invalid Dubhe Stellar field name');
      return [key.sym.toString(), val];
    })
  );
  if (raw.length !== layout.length || fields.size !== raw.length)
    throw new Error('Invalid Dubhe Stellar fields');
  return Object.fromEntries(
    layout.map(([name, type]) => {
      const field = fields.get('field_' + name);
      if (!field) throw new Error('Missing Stellar field ' + prefix + name);
      return [name, decodeField(schema, type, field, prefix + name)];
    })
  );
}

function encodeField(
  schema: StellarResourceSchema,
  type: FieldType,
  field: unknown,
  path: string
): xdr.ScVal {
  if (typeof type === 'object') return encodeFields(schema, type.fields, field, path + '.');
  if (type === 'String') return xdr.ScVal.scvString(validString(schema, field, path));
  if (type === 'vector<u32>')
    return xdr.ScVal.scvVec(
      vector<unknown>(schema, field, path).map((val) => encodeScalar('u32', val))
    );
  return encodeScalar(type, field);
}

function encodeFields(
  schema: StellarResourceSchema,
  layout: Layout,
  value: unknown,
  prefix: string
): xdr.ScVal {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== layout.length
  )
    throw new Error('Invalid Dubhe Stellar fields');
  const fields = value as RecordValue;
  const sorted = [...layout].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return xdr.ScVal.scvMap(
    sorted.map(([name, type]) => {
      if (!Object.prototype.hasOwnProperty.call(fields, name))
        throw new Error('Missing Stellar field ' + prefix + name);
      return new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('field_' + name),
        val: encodeField(schema, type, fields[name], prefix + name)
      });
    })
  );
}

export function encodeStellarRecord(schema: StellarResourceSchema, value: RecordValue) {
  return encodeFields(schema, schema.fields, value, '');
}

export function decodeStellarRecord(schema: StellarResourceSchema, value: xdr.ScVal): RecordValue {
  return decodeFields(schema, schema.fields, value, '');
}
