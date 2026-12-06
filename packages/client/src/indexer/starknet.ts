import { counterResource, counterValue } from '../indexed/counter';
import type { RpcRequest } from '../indexed/rpc';
import { normalizeAddress, normalizeDeployment, type Resources } from '../indexed/types';
import { starknetChainId } from '../starknet';
import { starknetSelector } from '../starknet/selector';
import type { EventSource, IndexedEvent } from './store';

interface Block {
  block_number: number;
  status: string;
  transactions: {
    receipt: {
      transaction_hash: string;
      execution_status: string;
      events: { from_address: string; keys: string[]; data: string[] }[];
    };
  }[];
}

export function createStarknetSource(config: {
  rpc: RpcRequest;
  chainId: string;
  address: string;
  fromBlock: bigint;
  resources: Resources;
  /** L1 settlement is the default. Use L2 for a trusted local devnet. */
  finality?: 'l1' | 'l2';
  blocksPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'starknet',
    chainId: starknetChainId(config.chainId),
    address: config.address
  });
  const resource = counterResource(config.resources);
  const selector = BigInt(starknetSelector('DubheRecord'));
  const span = config.blocksPerPoll ?? 16;
  if (config.fromBlock < 0n || !Number.isInteger(span) || span < 1 || span > 64) {
    throw new Error('Invalid Starknet index range');
  }
  return {
    deployment,
    start: config.fromBlock,
    async poll(cursor) {
      if (starknetChainId(await config.rpc<string>('starknet_chainId')) !== deployment.chainId) {
        throw new Error('Starknet index network mismatch');
      }
      const tip = BigInt(await config.rpc<number>('starknet_blockNumber'));
      const events: IndexedEvent[] = [];
      let next = cursor;
      for (; next <= tip && next < cursor + BigInt(span); next++) {
        const block = await config.rpc<Block>('starknet_getBlockWithReceipts', {
          block_id: { block_number: Number(next) }
        });
        if (!Number.isSafeInteger(block.block_number) || BigInt(block.block_number) !== next) {
          throw new Error('Unexpected Starknet block');
        }
        if (
          block.status !== 'ACCEPTED_ON_L1' &&
          !(config.finality === 'l2' && block.status === 'ACCEPTED_ON_L2')
        )
          break;
        for (const { receipt } of block.transactions) {
          if (receipt.execution_status !== 'SUCCEEDED') continue;
          for (const [index, event] of receipt.events.entries()) {
            if (
              normalizeAddress('starknet', event.from_address) !== deployment.address ||
              !event.keys.length ||
              BigInt(event.keys[0]) !== selector
            )
              continue;
            if (event.keys.length !== 2 || event.data.length !== 1)
              throw new Error('Invalid Starknet Dubhe event');
            events.push({
              transaction: receipt.transaction_hash,
              height: next,
              index,
              resource,
              owner: normalizeAddress('starknet', event.keys[1]),
              change: { kind: 'set', value: counterValue(BigInt(event.data[0])) }
            });
          }
        }
      }
      return { next, events };
    }
  };
}
