import { expect, it } from 'vitest';
import { createAptosSource } from './aptos';
import { MultiChainIndex } from './store';

type Ledger = Parameters<typeof createAptosSource>[0]['client'];
type Page = Awaited<ReturnType<Ledger['getTransactionPage']>>;
type Transaction = Page['transactions'][number];

const start = 9007199254740993n;
const owner = '0xbb';
const packageAddress = '0xaa';
const counterEvent = {
  type: '0xaa::resource_value::RecordSet',
  data: { owner, value: { field_value: 4 } }
};

function transaction(
  version: bigint,
  events: (typeof counterEvent)[],
  success: boolean
): Transaction {
  return {
    type: 'user_transaction',
    hash: '0x' + version.toString(16).padStart(64, '0'),
    version: version.toString(),
    success,
    events
  } as Transaction;
}

it('indexes only its own successful Aptos module events and preserves large ledger versions', async () => {
  let requested: [bigint, number] | undefined;
  const ledger: Ledger = {
    async getLedgerInfo() {
      return {
        chain_id: 4,
        ledger_version: String(start + 1n),
        oldest_ledger_version: String(start)
      } as Awaited<ReturnType<Ledger['getLedgerInfo']>>;
    },
    async getTransactionPage(offset, size) {
      requested = [offset, size];
      return {
        chainId: '4',
        transactions: [
          transaction(
            start,
            [{ ...counterEvent, type: '0xcc::resource_value::RecordSet' }, counterEvent],
            true
          ),
          transaction(start + 1n, [counterEvent], false)
        ]
      };
    }
  };
  const source = createAptosSource({
    client: ledger,
    chainId: '4',
    address: packageAddress,
    fromVersion: start,
    resources: { value: 'u32' }
  });
  const index = new MultiChainIndex(':memory:');
  try {
    expect(await index.sync(source)).toEqual({ indexed: 1, progressed: true });
    expect(requested).toEqual([start, 2]);
    const query = { ...source.deployment, resource: 'value', owner };
    expect(index.getRecord(query)).toMatchObject({
      value: { value: '4' },
      height: start.toString()
    });
    expect(index.getRecord({ ...query, chainId: '5' })).toBeNull();
    expect(index.getRecord({ ...query, owner: '0xcc' })).toBeNull();
    expect(await index.sync(source)).toEqual({ indexed: 0, progressed: false });
  } finally {
    index.close();
  }
});

it('rejects a mismatched, incomplete, or noncontiguous ledger page', async () => {
  const good = transaction(start, [counterEvent], true);
  let page: Page = { chainId: '5', transactions: [good] };
  const source = createAptosSource({
    client: {
      async getLedgerInfo() {
        return {
          chain_id: 4,
          ledger_version: start.toString(),
          oldest_ledger_version: start.toString()
        } as Awaited<ReturnType<Ledger['getLedgerInfo']>>;
      },
      async getTransactionPage() {
        return page;
      }
    },
    chainId: '4',
    address: packageAddress,
    fromVersion: start,
    resources: { value: 'u32' }
  });
  await expect(source.poll(start)).rejects.toThrow('network mismatch');
  page = { chainId: '4', transactions: [] };
  await expect(source.poll(start)).rejects.toThrow('Incomplete Aptos ledger page');
  page = { chainId: '4', transactions: [transaction(start + 1n, [counterEvent], true)] };
  await expect(source.poll(start)).rejects.toThrow('Unexpected Aptos ledger version');
  await expect(source.poll(start - 1n)).rejects.toThrow('history is pruned');
  page = { chainId: '4', transactions: [good] };
  expect(await source.poll(start)).toMatchObject({ next: start + 1n, events: [{ height: start }] });
});
