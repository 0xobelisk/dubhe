import { Buffer } from 'buffer';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { counterResource, counterValue, u64 } from '../indexed/counter';
import type { RpcRequest } from '../indexed/rpc';
import { normalizeAddress, normalizeDeployment, type Resources } from '../indexed/types';
import type { EventSource, IndexedEvent } from './store';

type TxResult = {
  code?: number;
  events?: { type: string; attributes: { key: string; value: string }[] }[];
};

export function createCosmWasmSource(config: {
  rpc: RpcRequest;
  chainId: string;
  address: string;
  fromHeight: bigint;
  resources: Resources;
  blocksPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'cosmwasm',
    chainId: config.chainId,
    address: config.address
  });
  const resource = counterResource(config.resources);
  const span = config.blocksPerPoll ?? 16;
  if (config.fromHeight < 1n || !Number.isInteger(span) || span < 1 || span > 64) {
    throw new Error('Invalid CosmWasm index range');
  }
  return {
    deployment,
    start: config.fromHeight,
    async poll(cursor) {
      const status = await config.rpc<{
        node_info: { network: string };
        sync_info: { latest_block_height: string; earliest_block_height: string };
      }>('status', {});
      if (status.node_info.network !== deployment.chainId)
        throw new Error('CosmWasm index network mismatch');
      if (cursor < u64(status.sync_info.earliest_block_height))
        throw new Error('CosmWasm block history is pruned');
      const head = u64(status.sync_info.latest_block_height);
      const events: IndexedEvent[] = [];
      let next = cursor;
      for (; next <= head && next < cursor + BigInt(span); next++) {
        const params = { height: next.toString() };
        const [block, results] = await Promise.all([
          config.rpc<{
            block: { header: { height: string; chain_id: string }; data: { txs: string[] | null } };
          }>('block', params),
          config.rpc<{ height: string; txs_results: TxResult[] | null }>('block_results', params)
        ]);
        const { header, data } = block.block;
        const transactions = data.txs ?? [];
        const outcomes = results.txs_results ?? [];
        if (
          u64(header.height) !== next ||
          u64(results.height) !== next ||
          header.chain_id !== deployment.chainId ||
          transactions.length !== outcomes.length
        ) {
          throw new Error('CosmWasm block and execution results disagree');
        }
        for (const [position, result] of outcomes.entries()) {
          if (result.code !== undefined && result.code !== 0) continue;
          for (const [index, event] of (result.events ?? []).entries()) {
            if (event.type !== 'wasm-dubhe_record') continue;
            const fields = new Map(event.attributes.map(({ key, value }) => [key, value]));
            if (fields.get('_contract_address') !== deployment.address) continue;
            if (fields.size !== event.attributes.length || fields.get('resource') !== resource) {
              throw new Error('Invalid CosmWasm Dubhe event');
            }
            events.push({
              transaction: bytesToHex(
                sha256(Buffer.from(transactions[position], 'base64'))
              ).toUpperCase(),
              height: next,
              index,
              resource,
              owner: normalizeAddress('cosmwasm', fields.get('owner') ?? ''),
              change: { kind: 'set', value: counterValue(fields.get('value')) }
            });
          }
        }
      }
      return { next, events };
    }
  };
}
