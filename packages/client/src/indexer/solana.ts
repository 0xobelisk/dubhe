import { PublicKey, type Connection } from '@solana/web3.js';
import { decodeRecord } from '../solana/records';
import { normalizeDeployment, resourceSchemas, type Resources } from '../indexed/types';
import type { EventSource, IndexedEvent } from './store';

const decoder = new TextDecoder('utf-8', { fatal: true });
const eventTag = Buffer.from('dubhe:v1').toString('base64');

export function createSolanaSource(config: {
  connection: Connection;
  chainId: string;
  programId: string;
  fromSlot: bigint;
  resources: Resources;
  slotsPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'solana',
    chainId: config.chainId,
    address: config.programId
  });
  const schemas = new Map(resourceSchemas(config.resources).map((schema) => [schema.name, schema]));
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
          if (!meta || meta.err || !meta.logMessages) continue;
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
            if (line === 'Log truncated' && targetInvoked)
              throw new Error('Solana program logs were truncated');
            const emitter = stack[stack.length - 1];
            if (emitter?.program !== deployment.address || !line.startsWith('Program data: '))
              continue;
            const [tag, resourceBytes, ownerBytes, valueBytes, ...rest] = line.slice(14).split(' ');
            if (tag !== eventTag) continue;
            if (
              resourceBytes === undefined ||
              ownerBytes === undefined ||
              valueBytes === undefined ||
              rest.length
            ) {
              throw new Error('Malformed Dubhe Solana event');
            }
            const resource = decoder.decode(Buffer.from(resourceBytes, 'base64'));
            const schema = schemas.get(resource);
            if (!schema) continue;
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
                value: decodeRecord(schema, Buffer.from(valueBytes, 'base64'))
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
