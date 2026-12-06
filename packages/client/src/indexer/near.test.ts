import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { base58 } from '@scure/base';
import { expect, it } from 'vitest';
import { NearRpcError, type NearBlock, type NearOutcome, type NearRpc } from '../near/rpc';
import { createNearSource, type NearDataBlock } from './near';
import { MultiChainIndex } from './store';

const id = (byte: number) => base58.encode(new Uint8Array(32).fill(byte));
const deployment = { chain: 'near', chainId: 'sandbox', address: 'counter.test.near' } as const;
const owner = 'actor.test.near';
const query = { ...deployment, resource: 'value', owner };

function block(height: number, previous: number): NearBlock {
  return {
    header: { height, hash: id(height), prev_hash: id(previous), prev_height: previous },
    chunks: [{ shard_id: 0 }]
  };
}

function receipt(
  height: number,
  key: number,
  value: string,
  status: NearOutcome['outcome']['status'],
  executor: string = deployment.address
): NearOutcome {
  return {
    id: id(key),
    block_hash: id(height),
    outcome: {
      executor_id: executor,
      status,
      logs: [
        'EVENT_JSON:' +
          JSON.stringify({
            standard: 'dubhe',
            version: '1.0.0',
            event: 'record_set',
            data: [{ resource: 'value', owner, value: { value } }]
          })
      ]
    }
  };
}

it('resumes between receipts of one transaction and deduplicates replay by receipt and log index', async () => {
  const first = block(10, 9);
  const second = block(12, 10);
  const firstReceipt = receipt(10, 30, '1', { SuccessReceiptId: id(31) });
  const secondReceipt = receipt(12, 31, '2', { SuccessValue: '' });
  const tx = id(50);
  const blocks: [NearBlock, NearOutcome[]][] = [
    [first, [firstReceipt]],
    [
      second,
      [
        secondReceipt,
        receipt(12, 32, '99', { Failure: 'rolled back' }),
        receipt(12, 33, '99', { SuccessValue: '' }, 'foreign.test.near')
      ]
    ]
  ];
  const data = new Map<number, NearDataBlock>(
    blocks.map(([value, receipts]) => [
      value.header.height,
      {
        block: value,
        shards: [
          {
            shard_id: 0,
            receipt_execution_outcomes: receipts.map((execution_outcome) => ({
              tx_hash: tx,
              execution_outcome
            }))
          }
        ]
      }
    ])
  );
  const rpc = {
    async call(method: string, params: { finality?: string; block_id?: number }) {
      if (method === 'status') return { chain_id: deployment.chainId };
      if (params.finality || params.block_id === 12) return second;
      if (params.block_id === 10) return first;
      throw new NearRpcError(method, 'UNKNOWN_BLOCK');
    }
  } as NearRpc;
  let unavailable = true;
  const source = createNearSource({
    rpc,
    accountId: deployment.address,
    chainId: deployment.chainId,
    fromBlock: 10n,
    resources: { value: 'u32' },
    blocksPerPoll: 1,
    async readBlock(height) {
      if (height === 12 && unavailable) throw new Error('missing receipt history');
      return data.get(height)!;
    }
  });
  const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-near-index-'));
  const filename = path.join(dir, 'index.sqlite');
  let index = new MultiChainIndex(filename);
  try {
    expect(await index.sync(source)).toEqual({ indexed: 1, progressed: true });
    expect(index.getRecord(query)).toMatchObject({
      value: { value: '1' },
      transaction: tx,
      receipt: id(30)
    });
    index.close();
    index = new MultiChainIndex(filename);
    expect(await index.sync(source)).toEqual({ indexed: 0, progressed: true });
    await expect(index.sync(source)).rejects.toThrow('missing receipt history');
    expect(index.getRecord(query)?.value.value).toBe('1');
    unavailable = false;
    expect(await index.sync(source)).toEqual({ indexed: 1, progressed: true });
    expect(index.getRecord(query)).toMatchObject({
      value: { value: '2' },
      transaction: tx,
      receipt: id(31)
    });
    expect(index.getRecord({ ...query, chainId: 'testnet' })).toBeNull();
    expect(await index.sync(source)).toEqual({ indexed: 0, progressed: false });

    const { DatabaseSync } = createRequire(process.execPath)(
      'node:sqlite'
    ) as typeof import('node:sqlite');
    const db = new DatabaseSync(filename);
    try {
      expect(
        db.prepare('SELECT event_id, event_index, transaction_id FROM events ORDER BY height').all()
      ).toEqual([
        { event_id: id(30), event_index: 0, transaction_id: tx },
        { event_id: id(31), event_index: 0, transaction_id: tx }
      ]);
      db.exec("UPDATE cursors SET next_height = '10'");
    } finally {
      db.close();
    }
    expect(await index.sync(source)).toEqual({ indexed: 0, progressed: true });
    expect(await index.sync(source)).toEqual({ indexed: 0, progressed: true });
    expect(await index.sync(source)).toEqual({ indexed: 0, progressed: true });
    expect(index.getRecord(query)?.value.value).toBe('2');
  } finally {
    index.close();
    await rm(dir, { recursive: true, force: true });
  }
});
