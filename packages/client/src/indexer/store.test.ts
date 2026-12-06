import { expect, it } from 'vitest';
import { MultiChainIndex, type EventSource, type IndexedEvent } from './store';

const address = '0x' + 'a'.repeat(40);
const owner = '0x' + 'b'.repeat(40);
const deployment = { chain: 'evm' as const, chainId: '1', address };
const event = (value: string): IndexedEvent => ({
  transaction: '0xsamehash',
  index: 0,
  height: 10n,
  owner,
  resource: 'value',
  change: { kind: 'set', value: { value } }
});

function source(chainId: string, value: string): EventSource {
  return {
    deployment: { ...deployment, chainId },
    start: 10n,
    poll: async (cursor) =>
      cursor === 10n
        ? { next: 11n, events: [event(value), event(value)] }
        : { next: cursor, events: [] }
  };
}

it('isolates identical addresses and event IDs across EVM networks and deduplicates replay', async () => {
  const index = new MultiChainIndex(':memory:');
  try {
    const first = source('1', '1');
    const results = await Promise.all([
      index.sync(first),
      index.sync(first),
      index.sync(source('2', '8'))
    ]);
    expect(results.map(({ indexed }) => indexed).sort()).toEqual([0, 1, 1]);
    expect(index.getRecord({ ...deployment, resource: 'value', owner })?.value.value).toBe('1');
    expect(
      index.getRecord({ ...deployment, chainId: '2', resource: 'value', owner })?.value.value
    ).toBe('8');
  } finally {
    index.close();
  }
});

it('rolls back already applied rows and retries the same cursor after an invalid event', async () => {
  const index = new MultiChainIndex(':memory:');
  try {
    await expect(
      index.sync({
        deployment,
        start: 10n,
        poll: async () => ({ next: 11n, events: [event('1'), { ...event('2'), owner: '0x0' }] })
      })
    ).rejects.toThrow('Invalid evm address');
    expect(index.getRecord({ ...deployment, resource: 'value', owner })).toBeNull();
    expect(await index.sync(source('1', '3'))).toMatchObject({ indexed: 1 });
    expect(index.getRecord({ ...deployment, resource: 'value', owner })?.value.value).toBe('3');
  } finally {
    index.close();
  }
});
