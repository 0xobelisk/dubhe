import { Buffer } from 'buffer';
import { sha256 } from '@noble/hashes/sha256';
import { PublicKey } from '@solana/web3.js';
import { keyedRecordLayout, scalarWidths, type StructuredResourceSchema } from '@0xobelisk/schema';
import type { FieldType, FieldValue, RecordValue, ScalarValue } from '../indexed/types';

export const KEYED_TAG = Buffer.from('dubhe:v2');
const discriminator = Buffer.from('DUBHERC2');
const text = new TextDecoder('utf-8', { fatal: true });
export type SolanaKey = readonly (ScalarValue | bigint)[];

function packScalar(type: keyof typeof scalarWidths, value: ScalarValue | bigint) {
  if (type === 'address') {
    if (typeof value !== 'string') throw new Error('Expected Solana address');
    return Buffer.from(new PublicKey(value).toBytes());
  }
  const bytes = Buffer.alloc(scalarWidths[type]);
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw new Error('Expected Solana boolean');
    bytes[0] = Number(value);
    return bytes;
  }
  if (
    typeof value !== 'bigint' &&
    (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 78)
  )
    throw new Error(`Invalid Solana ${type}`);
  let integer = BigInt(value);
  if (integer < 0n || integer >= 1n << BigInt(bytes.length * 8))
    throw new Error(`Solana ${type} out of range`);
  for (let i = 0; i < bytes.length; i++, integer >>= 8n) bytes[i] = Number(integer & 255n);
  return bytes;
}

function length(size: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(size);
  return bytes;
}

function packValue(
  schema: StructuredResourceSchema,
  type: FieldType,
  value: FieldValue,
  path: string
): Buffer {
  if (typeof type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error(`Expected struct at ${path}`);
    const entries = value as RecordValue;
    return packFields(schema, type.fields, entries, path + '.');
  }
  if (type === 'String') {
    const limits = schema.limits![path];
    if (
      typeof value !== 'string' ||
      /[^\x00-\x7f]/u.test(value) ||
      value.length < (limits.minBytes ?? 0) ||
      value.length > limits.maxBytes!
    )
      throw new Error(`Invalid Solana string at ${path}`);
    return Buffer.concat([length(value.length), Buffer.from(value, 'ascii')]);
  }
  if (type === 'vector<u32>') {
    if (!Array.isArray(value) || value.length > schema.limits![path].maxItems!)
      throw new Error(`Invalid Solana vector at ${path}`);
    return Buffer.concat([length(value.length), ...value.map((item) => packScalar('u32', item))]);
  }
  if (typeof value !== 'string' && typeof value !== 'boolean')
    throw new Error(`Invalid Solana scalar at ${path}`);
  return packScalar(type, value);
}

function packFields(
  schema: StructuredResourceSchema,
  fields: [string, FieldType][],
  value: RecordValue,
  prefix: string
) {
  if (Object.keys(value).length !== fields.length) throw new Error('Invalid Solana field count');
  return Buffer.concat(
    fields.map(([name, type]) => {
      if (!Object.prototype.hasOwnProperty.call(value, name))
        throw new Error(`Missing Solana field ${prefix}${name}`);
      return packValue(schema, type, value[name], prefix + name);
    })
  );
}

export function packKey(schema: StructuredResourceSchema, input: SolanaKey) {
  if (!schema.keys || input.length !== schema.keys.length)
    throw new Error('Invalid Solana resource key arity');
  return Buffer.concat(schema.keys.map(([, type], i) => packScalar(type, input[i])));
}

export function packRecord(schema: StructuredResourceSchema, value: RecordValue) {
  keyedRecordLayout(schema);
  return packFields(schema, schema.fields, value, '');
}

class Reader {
  private offset = 0;
  constructor(private readonly bytes: Buffer) {}
  take(size: number) {
    const end = this.offset + size;
    if (end > this.bytes.length) throw new Error('Truncated Solana record');
    const part = this.bytes.subarray(this.offset, end);
    this.offset = end;
    return part;
  }
  finish() {
    if (this.offset !== this.bytes.length) throw new Error('Unexpected Solana record bytes');
  }
  scalar(type: keyof typeof scalarWidths): ScalarValue {
    const data = this.take(scalarWidths[type]);
    if (type === 'address') return new PublicKey(data).toBase58();
    if (type === 'bool') {
      if (data[0] > 1) throw new Error('Invalid Solana boolean');
      return data[0] === 1;
    }
    let integer = 0n;
    for (let i = data.length - 1; i >= 0; i--) integer = (integer << 8n) | BigInt(data[i]);
    return integer.toString();
  }
  field(schema: StructuredResourceSchema, type: FieldType, path: string): FieldValue {
    if (typeof type === 'object')
      return Object.fromEntries(
        type.fields.map(([name, child]) => [name, this.field(schema, child, path + '.' + name)])
      );
    if (type === 'String') {
      const size = this.take(4).readUInt32LE();
      const limits = schema.limits![path];
      if (size < (limits.minBytes ?? 0) || size > limits.maxBytes!)
        throw new Error(`Invalid Solana string at ${path}`);
      const bytes = this.take(size);
      if (bytes.some((byte) => byte > 127)) throw new Error(`Invalid Solana ASCII at ${path}`);
      return text.decode(bytes);
    }
    if (type === 'vector<u32>') {
      const size = this.take(4).readUInt32LE();
      if (size > schema.limits![path].maxItems!)
        throw new Error(`Invalid Solana vector at ${path}`);
      return Array.from({ length: size }, () => this.scalar('u32'));
    }
    return this.scalar(type);
  }
}

export function unpackKey(schema: StructuredResourceSchema, bytes: Buffer): ScalarValue[] {
  const reader = new Reader(bytes);
  const key = schema.keys!.map(([, type]) => reader.scalar(type));
  reader.finish();
  return key;
}

export function unpackRecord(schema: StructuredResourceSchema, bytes: Buffer): RecordValue {
  const { payloadBytes } = keyedRecordLayout(schema);
  if (bytes.length > payloadBytes) throw new Error('Solana payload exceeds schema capacity');
  const reader = new Reader(bytes);
  const value = Object.fromEntries(
    schema.fields.map(([field, type]) => [field, reader.field(schema, type, field)])
  );
  reader.finish();
  return value;
}

export function keyedAddress(program: PublicKey, resource: string, owner: PublicKey, key: Buffer) {
  return PublicKey.findProgramAddressSync(
    [KEYED_TAG, sha256(Buffer.from(resource)), owner.toBuffer(), sha256(key)],
    program
  )[0];
}

export function unpackAccount(
  schema: StructuredResourceSchema,
  data: Uint8Array,
  owner: PublicKey,
  key: Buffer
) {
  const { headerBytes, accountBytes, payloadBytes } = keyedRecordLayout(schema);
  const buffer = Buffer.from(data);
  if (
    buffer.length !== accountBytes ||
    !buffer.subarray(0, 8).equals(discriminator) ||
    buffer[8] !== 2 ||
    !buffer.subarray(9, 41).equals(owner.toBuffer()) ||
    !buffer.subarray(41, headerBytes - 2).equals(key)
  )
    throw new Error('Invalid Solana keyed account identity');
  const size = buffer.readUInt16LE(headerBytes - 2);
  if (size > payloadBytes || buffer.subarray(headerBytes + size).some((byte) => byte !== 0))
    throw new Error('Invalid Solana keyed account length or padding');
  return unpackRecord(schema, buffer.subarray(headerBytes, headerBytes + size));
}
