import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction
} from '@solana/web3.js';
import { loadConfig } from '../../../packages/codegen/dist/index.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = await loadConfig(path.resolve(root, '../../guild-inventory.config.ts'));
const resource = config.resources.weapon;
assert.deepEqual(resource.keys, ['season_id', 'item_id']);

const widths = new Map([
  ['u8', 1],
  ['u32', 4],
  ['u64', 8],
  ['String', 4 + 64],
  ['vector<u32>', 4 + 8 * 4]
]);
function maxSize(type) {
  if (widths.has(type)) return widths.get(type);
  assert.ok(Object.hasOwn(config.structs, type), `Unexpected field type ${type}`);
  return Object.values(config.structs[type]).reduce((size, child) => size + maxSize(child), 0);
}
const keyBytes = resource.keys.reduce((size, name) => size + maxSize(resource.fields[name]), 0);
const payloadBytes = Object.entries(resource.fields)
  .filter(([name]) => !resource.keys.includes(name))
  .reduce((size, [, type]) => size + maxSize(type), 0);
const headerBytes = 8 + 1 + 32 + keyBytes + 2;
const accountBytes = headerBytes + payloadBytes;
assert.deepEqual(
  { keyBytes, payloadBytes, accountBytes },
  { keyBytes: 12, payloadBytes: 125, accountBytes: 180 }
);

const sha256 = (value) => createHash('sha256').update(value).digest();
const testKey = (i) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, () => i));
const program = testKey(9).publicKey;
const alice = testKey(1);
const bob = testKey(2);
function key(season, item) {
  const bytes = Buffer.alloc(12);
  bytes.writeUInt32LE(season, 0);
  bytes.writeBigUInt64LE(item, 4);
  return bytes;
}
function record(owner, tuple) {
  return PublicKey.findProgramAddressSync(
    [Buffer.from('dubhe:v2'), sha256('weapon'), owner.toBuffer(), sha256(tuple)],
    program
  )[0];
}
const item = 9007199254740993n;
const tuple = key(7, item);
assert.equal(tuple.toString('hex'), '070000000100000000002000');
assert.equal(tuple.readBigUInt64LE(4), item);
const source = record(alice.publicKey, tuple);
const target = record(bob.publicKey, tuple);
const old = PublicKey.findProgramAddressSync(
  [Buffer.from('dubhe'), Buffer.from('weapon'), alice.publicKey.toBuffer()],
  program
)[0];
assert.equal(
  new Set(
    [
      source,
      target,
      record(alice.publicKey, key(8, item)),
      record(alice.publicKey, key(7, item + 1n)),
      old
    ].map((address) => address.toBase58())
  ).size,
  5
);

// Build the worst-case native payload in schema order, including Borsh length prefixes.
const payload = Buffer.alloc(payloadBytes);
let offset = payload.writeUInt32LE(29);
offset = payload.writeUInt8(4, offset);
offset = payload.writeUInt32LE(64, offset);
offset += payload.write('A'.repeat(64), offset, 'ascii');
offset = payload.writeUInt32LE(8, offset);
for (let i = 0; i < 8; i++) offset = payload.writeUInt32LE(i, offset);
offset = payload.writeUInt32LE(90, offset);
offset = payload.writeUInt32LE(23, offset);
assert.equal(payload.writeBigUInt64LE(9007199254740997n, offset), payload.length);

const signer = { pubkey: alice.publicKey, isSigner: true, isWritable: true };
const sourceAccount = { pubkey: source, isSigner: false, isWritable: true };
const targetAccount = { pubkey: target, isSigner: false, isWritable: true };
const system = { pubkey: SystemProgram.programId, isSigner: false, isWritable: false };
const recentBlockhash = testKey(3).publicKey.toBase58();
function bytesOnWire(keys, data) {
  const tx = new Transaction({ feePayer: alice.publicKey, recentBlockhash });
  tx.add(new TransactionInstruction({ programId: program, keys, data }));
  tx.sign(alice);
  return tx.serialize().length;
}
const mintTxBytes = bytesOnWire(
  [signer, sourceAccount, system],
  Buffer.concat([Buffer.from([0]), tuple, payload])
);
const transferTxBytes = bytesOnWire(
  [signer, sourceAccount, targetAccount, system],
  Buffer.concat([Buffer.from([1]), tuple, bob.publicKey.toBuffer()])
);
assert.ok(mintTxBytes <= 1232 && transferTxBytes <= 1232);

const result = { accountBytes, keyHex: tuple.toString('hex'), mintTxBytes, transferTxBytes };
if (process.env.DUBHE_SOLANA_DESIGN_RPC) {
  const url = new URL(process.env.DUBHE_SOLANA_DESIGN_RPC);
  assert.ok(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
  const rpc = new Connection(url.href, 'confirmed');
  result.localRentExemptionLamports = await rpc.getMinimumBalanceForRentExemption(accountBytes);
  assert.ok(result.localRentExemptionLamports > 0);
}
console.log(JSON.stringify(result));
