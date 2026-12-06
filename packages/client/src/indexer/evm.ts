import { decodeWords, signature, signatureHash } from '../evm/abi';
import { createEvmRpc, quantity, type RpcRequest } from '../evm/rpc';
import {
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
  type Resources
} from '../indexed/types';
import type { EventSource, IndexedEvent } from './store';

interface Log {
  address: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
  removed?: boolean;
  topics: string[];
  data: string;
}

export function createEvmSource(config: {
  rpc: string | RpcRequest;
  chainId: string;
  address: string;
  fromBlock: bigint;
  resources: Resources;
  /** Supply confirmations instead of a finalized block tag for chains that lack it. */
  confirmations?: bigint;
  blocksPerPoll?: bigint;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'evm',
    chainId: config.chainId,
    address: config.address
  });
  const rpc = typeof config.rpc === 'string' ? createEvmRpc(config.rpc) : config.rpc;
  const schemas = resourceSchemas(config.resources);
  const topics = new Map(
    schemas.map((schema) => [
      signatureHash(
        signature(`DubheSet_${schema.name}`, [
          ...(schema.global ? [] : ['address' as const]),
          ...schema.fields.map(([, type]) => type)
        ])
      ),
      schema
    ])
  );
  const blocksPerPoll = config.blocksPerPoll ?? 1000n;
  if (
    blocksPerPoll < 1n ||
    config.fromBlock < 0n ||
    (config.confirmations !== undefined && config.confirmations < 0n) ||
    !topics.size
  ) {
    throw new Error('Invalid EVM index source configuration');
  }

  return {
    deployment,
    start: config.fromBlock,
    async poll(cursor) {
      if (BigInt(await rpc<string>('eth_chainId')) !== BigInt(deployment.chainId)) {
        throw new Error('EVM index source RPC chain ID does not match its deployment');
      }
      const head = await rpc<{ number: string } | null>('eth_getBlockByNumber', [
        config.confirmations === undefined ? 'finalized' : 'latest',
        false
      ]);
      if (!head) throw new Error('EVM RPC returned no usable block head');
      const tip = BigInt(head.number) - (config.confirmations ?? 0n);
      if (tip < cursor) return { next: cursor, events: [] };

      const last = cursor + blocksPerPoll - 1n;
      const end = last < tip ? last : tip;
      const logs = await rpc<Log[]>('eth_getLogs', [
        {
          address: deployment.address,
          fromBlock: quantity(cursor),
          toBlock: quantity(end),
          topics: [[...topics.keys()]]
        }
      ]);
      const events: IndexedEvent[] = logs.map((log) => {
        const schema = topics.get(log.topics[0]?.toLowerCase());
        if (
          !schema ||
          log.removed ||
          normalizeAddress('evm', log.address) !== deployment.address ||
          log.topics.length !== (schema.global ? 1 : 2)
        ) {
          throw new Error('EVM RPC returned an unexpected resource event');
        }
        const owner = schema.global
          ? undefined
          : (decodeWords(log.topics[1], ['address'])[0] as string);
        const fields = decodeWords(
          log.data,
          schema.fields.map(([, type]) => type)
        );
        const index = Number(BigInt(log.logIndex));
        if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid EVM log index');
        return {
          transaction: log.transactionHash,
          index,
          height: BigInt(log.blockNumber),
          resource: schema.name,
          owner,
          change: {
            kind: 'set',
            value: Object.fromEntries(schema.fields.map(([name], i) => [name, fields[i]]))
          }
        };
      });
      events.sort((a, b) =>
        a.height === b.height ? a.index - b.index : a.height < b.height ? -1 : 1
      );
      return { next: end + 1n, events };
    }
  };
}
