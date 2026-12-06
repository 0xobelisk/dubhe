import { PublicKey } from '@solana/web3.js';
import { type RecordValue, type Scalar, resourceSchemas } from '../indexed/types';

type Schema = ReturnType<typeof resourceSchemas>[number];
const widths: Record<Scalar, number> = {
  u8: 1,
  u32: 4,
  u64: 8,
  u128: 16,
  u256: 32,
  bool: 1,
  address: 32
};
const utf8 = new TextEncoder();

export function recordAddress(program: PublicKey, schema: Schema, owner?: PublicKey): PublicKey {
  if (schema.global === (owner !== undefined))
    throw new Error(`Unexpected owner for Solana resource ${schema.name}`);
  return PublicKey.findProgramAddressSync(
    [utf8.encode('dubhe'), utf8.encode(schema.name), owner?.toBytes() ?? new Uint8Array()],
    program
  )[0];
}

export function decodeRecord(schema: Schema, bytes: Uint8Array): RecordValue {
  const expected = schema.fields.reduce((size, [, type]) => size + widths[type], 0);
  if (bytes.length !== expected) throw new Error(`Invalid Solana account data for ${schema.name}`);
  let offset = 0;
  return Object.fromEntries(
    schema.fields.map(([name, type]) => {
      const field = bytes.subarray(offset, offset + widths[type]);
      offset += widths[type];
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
