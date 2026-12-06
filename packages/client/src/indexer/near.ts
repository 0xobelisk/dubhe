import { base58 } from '@scure/base';
import {
  normalizeAddress,
  normalizeDeployment,
  structuredResourceSchemas,
  type Structs,
  type Resources
} from '../indexed/types';
import { decodeNearKey, decodeNearRecord } from '../near/records';
import {
  NearRpcError,
  outcomeSucceeded,
  type NearBlock,
  type NearOutcome,
  type NearRpc
} from '../near/rpc';
import type { EventSource, IndexedEvent } from './store';

interface NearExecution {
  tx_hash?: string | null;
  execution_outcome: NearOutcome;
}

export interface NearDataBlock {
  block: NearBlock;
  shards: { shard_id: number; receipt_execution_outcomes: NearExecution[] }[];
}

export function createNearDataReader(config: {
  url: string;
  apiKey?: string;
  fetch?: typeof fetch;
}) {
  const fetcher = config.fetch ?? fetch;
  const root = config.url.replace(/\/+$/, '');
  return async (height: number): Promise<NearDataBlock> => {
    const response = await fetcher(`${root}/v0/block/${height}`, {
      headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : undefined,
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) {
      throw new Error(
        `NEAR finalized receipt data unavailable at block ${height} (HTTP ${response.status})`
      );
    }
    return (await response.json()) as NearDataBlock;
  };
}

function hash(value: unknown, field: string) {
  if (
    typeof value !== 'string' ||
    !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) ||
    base58.decode(value).length !== 32
  ) {
    throw new Error(`Invalid NEAR ${field}`);
  }
  return value;
}

const prefix = 'EVENT_JSON:';

export function createNearSource(config: {
  rpc: NearRpc;
  chainId: string;
  accountId: string;
  fromBlock: bigint;
  resources: Resources;
  structs?: Structs;
  readBlock: (height: number) => Promise<NearDataBlock>;
  blocksPerPoll?: number;
  concurrentReads?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'near',
    chainId: config.chainId,
    address: config.accountId
  });
  const schemas = new Map(
    structuredResourceSchemas(config.resources, config.structs).map((schema) => [
      schema.name,
      schema
    ])
  );
  const limit = config.blocksPerPoll ?? 16;
  const concurrency = config.concurrentReads ?? 4;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 128 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 16 ||
    config.fromBlock < 0n
  ) {
    throw new Error('Invalid NEAR index source configuration');
  }

  function parseBlock(canonical: NearBlock, data: NearDataBlock): IndexedEvent[] {
    const { header } = canonical;
    if (data.block.header.hash !== header.hash || data.block.header.height !== header.height) {
      throw new Error(`NEAR receipt feed does not match finalized block ${header.height}`);
    }
    const shardIds = new Set(data.shards.map(({ shard_id }) => shard_id));
    if (
      shardIds.size !== data.shards.length ||
      canonical.chunks.some(({ shard_id }) => !shardIds.has(shard_id))
    ) {
      throw new Error(`Incomplete NEAR receipt data at block ${header.height}`);
    }
    const events: IndexedEvent[] = [];
    for (const shard of data.shards) {
      for (const { tx_hash, execution_outcome } of shard.receipt_execution_outcomes) {
        const { id, block_hash, outcome } = execution_outcome;
        if (outcome.executor_id !== deployment.address || !outcomeSucceeded(outcome.status))
          continue;
        if (block_hash !== header.hash) throw new Error('NEAR receipt belongs to another block');
        for (const [index, log] of outcome.logs.entries()) {
          if (!log.startsWith(prefix)) continue;
          let event: { standard?: string; version?: string; event?: string; data?: unknown };
          try {
            const parsed = JSON.parse(log.slice(prefix.length));
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            event = parsed;
          } catch {
            continue;
          }
          if (
            event.standard !== 'dubhe' ||
            (event.version !== '1.0.0' && event.version !== '2.0.0')
          )
            continue;
          const keyed = event.version === '2.0.0';
          const remove = event.event === 'record_delete';
          if (event.event !== 'record_set' && (!keyed || !remove)) continue;
          if (
            !Array.isArray(event.data) ||
            event.data.length !== 1 ||
            !event.data[0] ||
            typeof event.data[0].resource !== 'string'
          ) {
            throw new Error('Invalid Dubhe NEAR event payload');
          }
          const { resource, owner, value, key } = event.data[0];
          const schema = schemas.get(resource);
          if (!schema) continue;
          if (keyed !== Boolean(schema.keys) || (remove && value !== undefined))
            throw new Error('NEAR event does not match resource schema');
          if (schema.global ? owner !== null : typeof owner !== 'string') {
            throw new Error('Invalid Dubhe NEAR event owner');
          }
          events.push({
            height: BigInt(header.height),
            transaction: hash(tx_hash, 'transaction hash'),
            receipt: hash(id, 'receipt ID'),
            index,
            resource,
            owner: schema.global ? undefined : normalizeAddress('near', owner),
            key: keyed ? decodeNearKey(schema, key) : undefined,
            change: remove
              ? { kind: 'delete' }
              : { kind: 'set', value: decodeNearRecord(schema, value) }
          });
        }
      }
    }
    return events;
  }

  async function blockAt(height: number): Promise<NearBlock | null> {
    try {
      const block = await config.rpc.call<NearBlock>('block', { block_id: height });
      if (block.header.height !== height) throw new Error('NEAR RPC returned an unexpected height');
      return block;
    } catch (error) {
      if (error instanceof NearRpcError && error.causeName === 'UNKNOWN_BLOCK') return null;
      throw error;
    }
  }

  return {
    deployment,
    start: config.fromBlock,
    async poll(cursor) {
      const start = Number(cursor);
      if (!Number.isSafeInteger(start)) throw new Error('NEAR index height is out of range');
      const [status, tip] = await Promise.all([
        config.rpc.call<{ chain_id: string }>('status', []),
        config.rpc.call<NearBlock>('block', { finality: 'final' })
      ]);
      if (status.chain_id !== deployment.chainId)
        throw new Error('NEAR index RPC network mismatch');
      if (start > tip.header.height) return { next: cursor, events: [] };
      const end = Math.min(start + limit - 1, tip.header.height);
      // Anchor the page to one canonical finalized RPC block, then follow its parent chain.
      // This avoids a canonical RPC request for every height and proves which heights were skipped.
      let anchor = end === tip.header.height ? tip : await blockAt(end);
      if (!anchor) {
        for (let height = end + 1; height <= Math.min(end + 16, tip.header.height); height++) {
          anchor = height === tip.header.height ? tip : await blockAt(height);
          if (anchor) break;
        }
      }
      if (!anchor) throw new Error(`Cannot anchor NEAR history near block ${end}`);
      let expected: { height: number; hash: string } = anchor.header;
      let next = anchor.header.height + 1;
      if (anchor.header.height > end) {
        const parent = anchor.header.prev_height;
        if (parent === undefined || parent >= anchor.header.height) {
          throw new Error(`Invalid NEAR parent height at block ${anchor.header.height}`);
        }
        if (parent < start) return { next: BigInt(anchor.header.height), events: [] };
        expected = { height: parent, hash: anchor.header.prev_hash };
        next = anchor.header.height;
      }
      const pages: IndexedEvent[][] = [];
      type ReadResult = { data: NearDataBlock } | { error: unknown };
      let pending = new Map<number, Promise<ReadResult>>();
      for (;;) {
        if (!pending.has(expected.height)) {
          const top = expected.height;
          pending = new Map(
            Array.from({ length: Math.min(concurrency, top - start + 1) }, (_, offset) => {
              const height = top - offset;
              const result = config.readBlock(height).then(
                (data): ReadResult => ({ data }),
                (error): ReadResult => ({ error })
              );
              return [height, result];
            })
          );
        }
        // Read speculatively, but only consume heights reached through the anchored parent links.
        const result = await pending.get(expected.height)!;
        if ('error' in result) throw result.error;
        const { data } = result;
        const canonical = expected.height === anchor.header.height ? anchor : data.block;
        if (
          data.block.header.hash !== expected.hash ||
          data.block.header.height !== expected.height
        ) {
          throw new Error(`NEAR receipt feed does not match finalized block ${expected.height}`);
        }
        pages.push(parseBlock(canonical, data));
        const { height, prev_height: parent, prev_hash: parentHash } = canonical.header;
        if (height === start || (parent !== undefined && parent < start)) break;
        if (parent === undefined || parent >= height || !parentHash) {
          throw new Error(`Invalid NEAR parent link at block ${height}`);
        }
        expected = { height: parent, hash: parentHash };
      }
      return { next: BigInt(next), events: pages.reverse().flat() };
    }
  };
}
