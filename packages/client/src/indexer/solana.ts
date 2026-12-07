import { Buffer } from 'buffer';
import { PublicKey, type Connection } from '@solana/web3.js';
import { decodeRecord, solanaSchemas } from '../solana/records';
import { KEYED_TAG, unpackKey, unpackRecord } from '../solana/keyed';
import { normalizeDeployment, type Resources, type Structs } from '../indexed/types';
import type { EventSource, IndexedEvent } from './store';

const decoder = new TextDecoder('utf-8', { fatal: true });
const eventTag = Buffer.from('dubhe:v1').toString('base64');
const keyedTag = KEYED_TAG.toString('base64');

export function createSolanaSource(config: {
  connection: Connection;
  chainId: string;
  programId: string;
  fromSlot: bigint;
  resources: Resources;
  structs?: Structs;
  slotsPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'solana',
    chainId: config.chainId,
    address: config.programId
  });
  const { schemas, legacy } = solanaSchemas(config.resources, config.structs);
  const batch = config.slotsPerPoll ?? 64;
  if (
    !schemas.size ||
    config.fromSlot < 0n ||
    !Number.isSafeInteger(batch) ||
    batch < 1 ||
    batch > 512
  ) {
    throw new Error('Invalid Solana index source configuration');
  }

  return {
    deployment,
    start: config.fromSlot,
    async poll(cursor) {
      if ((await config.connection.getGenesisHash()) !== deployment.chainId) {
        throw new Error('Solana index source RPC genesis hash does not match its deployment');
      }
      const first = Number(cursor);
      if (!Number.isSafeInteger(first)) throw new Error('Solana index slot is out of range');
      const [tip, firstAvailable] = await Promise.all([
        config.connection.getSlot('finalized'),
        config.connection.getFirstAvailableBlock()
      ]);
      if (first < firstAvailable)
        throw new Error(`Solana history before slot ${firstAvailable} is unavailable`);
      if (first > tip) return { next: cursor, events: [] };

      const last = Math.min(tip, first + batch - 1);
      const slots = (await config.connection.getBlocks(first, last, 'finalized')).sort(
        (a, b) => a - b
      );
      const events: IndexedEvent[] = [];
      for (const slot of slots) {
        if (slot < first || slot > last)
          throw new Error('Solana returned a slot outside the requested range');
        const block = await config.connection.getBlock(slot, {
          commitment: 'finalized',
          maxSupportedTransactionVersion: 0,
          transactionDetails: 'full',
          rewards: false
        });
        if (!block) throw new Error(`Solana returned no block at confirmed slot ${slot}`);
        for (const { meta, transaction } of block.transactions) {
          const mentionsTarget = () =>
            [
              ...(transaction.message?.staticAccountKeys ?? []),
              ...(meta?.loadedAddresses?.writable ?? []),
              ...(meta?.loadedAddresses?.readonly ?? [])
            ].some((key) => key.toBase58() === deployment.address);
          if (meta?.err) continue;
          if (!meta?.logMessages) {
            if (mentionsTarget()) throw new Error('Missing Solana program logs');
            continue;
          }
          const stack: { program: string; events: IndexedEvent[] }[] = [];
          const pending: IndexedEvent[] = [];
          let targetInvoked = false;
          for (const [index, line] of meta.logMessages.entries()) {
            const invocation = /^Program ([1-9A-HJ-NP-Za-km-z]+) invoke \[(\d+)\]$/.exec(line);
            if (invocation) {
              if (Number(invocation[2]) !== stack.length + 1)
                throw new Error('Invalid Solana invocation stack');
              stack.push({ program: invocation[1], events: [] });
              targetInvoked ||= invocation[1] === deployment.address;
              continue;
            }
            const completion = /^Program ([1-9A-HJ-NP-Za-km-z]+) (success|failed:.*)$/.exec(line);
            if (completion) {
              const frame = stack.pop();
              if (frame?.program !== completion[1])
                throw new Error('Unbalanced Solana invocation stack');
              if (completion[2] === 'success') {
                (stack[stack.length - 1]?.events ?? pending).push(...frame.events);
              }
              continue;
            }
            if (line === 'Log truncated' && (targetInvoked || mentionsTarget()))
              throw new Error('Solana program logs were truncated');
            const emitter = stack[stack.length - 1];
            if (emitter?.program !== deployment.address || !line.startsWith('Program data: '))
              continue;
            const [tag, resourceBytes, ownerBytes, ...data] = line.slice(14).split(' ');
            if (tag !== eventTag && tag !== keyedTag) continue;
            if (resourceBytes === undefined || ownerBytes === undefined)
              throw new Error('Malformed Solana event identity');
            const resource = decoder.decode(Buffer.from(resourceBytes, 'base64'));
            const schema = schemas.get(resource);
            if (!schema) continue;
            if (tag === keyedTag) {
              const [keyBytes, op, payload] = data;
              if (
                !schema.keys ||
                !ownerBytes ||
                !keyBytes ||
                (op !== 'AA==' && op !== 'AQ==') ||
                (op === 'AA==' ? data.length !== 3 || !payload : data.length !== 2)
              )
                throw new Error('Malformed Solana keyed resource event');
              emitter.events.push({
                transaction: transaction.signatures[0],
                index,
                height: BigInt(slot),
                resource,
                owner: new PublicKey(Buffer.from(ownerBytes, 'base64')).toBase58(),
                key: unpackKey(schema, Buffer.from(keyBytes, 'base64')),
                change:
                  op === 'AQ=='
                    ? { kind: 'delete' }
                    : {
                        kind: 'set',
                        value: unpackRecord(schema, Buffer.from(payload, 'base64'))
                      }
              });
              continue;
            }
            if (schema.keys || data.length !== 1) {
              throw new Error('Malformed Dubhe Solana event');
            }
            if (schema.global !== (ownerBytes === ''))
              throw new Error('Malformed Dubhe Solana event owner');
            const owner = schema.global
              ? undefined
              : new PublicKey(Buffer.from(ownerBytes, 'base64')).toBase58();
            emitter.events.push({
              transaction: transaction.signatures[0],
              index,
              height: BigInt(slot),
              resource,
              owner,
              change: {
                kind: 'set',
                value: decodeRecord(legacy.get(resource)!, Buffer.from(data[0], 'base64'))
              }
            });
          }
          if (targetInvoked && stack.length) throw new Error('Incomplete Solana program logs');
          events.push(...pending);
        }
      }
      return { next: BigInt(last) + 1n, events };
    }
  };
}
