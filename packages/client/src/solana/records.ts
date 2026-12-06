import { PublicKey } from '@solana/web3.js';
import { keyedRecordLayout, scalarWidths } from '@0xobelisk/schema';
import {
  resourceSchemas,
  structuredResourceSchemas,
  type RecordValue,
  type Resources,
  type Structs
} from '../indexed/types';

type Schema = ReturnType<typeof resourceSchemas>[number];
const utf8 = new TextEncoder();

export function solanaSchemas(resources: Resources, structs?: Structs) {
  const schemas = new Map(
    structuredResourceSchemas(resources, structs).map((schema) => [schema.name, schema])
  );
  for (const schema of schemas.values()) {
    if (schema.keys) keyedRecordLayout(schema);
  }
  const legacy = new Map(
    resourceSchemas(
      Object.fromEntries(Object.entries(resources).filter(([name]) => !schemas.get(name)?.keys))
    ).map((schema) => [schema.name, schema])
  );
  return { schemas, legacy };
}
export function recordAddress(
  program: PublicKey,
  schema: Pick<Schema, 'name' | 'global'>,
  owner?: PublicKey
): PublicKey {
  if (schema.global === (owner !== undefined))
    throw new Error(`Unexpected owner for Solana resource ${schema.name}`);
  return PublicKey.findProgramAddressSync(
    [utf8.encode('dubhe'), utf8.encode(schema.name), owner?.toBytes() ?? new Uint8Array()],
    program
  )[0];
}

export function decodeRecord(schema: Schema, bytes: Uint8Array): RecordValue {
  const expected = schema.fields.reduce((size, [, type]) => size + scalarWidths[type], 0);
  if (bytes.length !== expected) throw new Error(`Invalid Solana account data for ${schema.name}`);
  let offset = 0;
  return Object.fromEntries(
    schema.fields.map(([name, type]) => {
      const field = bytes.subarray(offset, offset + scalarWidths[type]);
      offset += scalarWidths[type];
      if (type === 'address') return [name, new PublicKey(field).toBase58()];
      if (type === 'bool') {
        if (field[0] > 1) throw new Error(`Invalid Solana boolean at ${schema.name}.${name}`);
        return [name, field[0] === 1];
      }
      let value = 0n;
      for (let i = field.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(field[i]);
      return [name, value.toString()];
    })
  );
}
