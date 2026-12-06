import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

it('migrates existing event identities without losing records or replay protection', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-legacy-index-'));
  const filename = path.join(dir, 'index.sqlite');
  try {
    const { DatabaseSync } = createRequire(process.execPath)(
      'node:sqlite'
    ) as typeof import('node:sqlite');
    const old = new DatabaseSync(filename);
    try {
      old.exec(`
        CREATE TABLE events (
          chain TEXT, chain_id TEXT, deployment TEXT, transaction_id TEXT, event_index INTEGER,
          height TEXT NOT NULL, resource TEXT NOT NULL, owner TEXT NOT NULL, change_json TEXT NOT NULL,
          PRIMARY KEY (chain, chain_id, deployment, transaction_id, event_index)
        ) STRICT;
        CREATE TABLE records (
          chain TEXT, chain_id TEXT, deployment TEXT, resource TEXT, owner TEXT,
          value_json TEXT NOT NULL, transaction_id TEXT NOT NULL, height TEXT NOT NULL,
          PRIMARY KEY (chain, chain_id, deployment, resource, owner)
        ) STRICT;
      `);
      old
        .prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(
          'evm',
          '1',
          address,
          '0xsamehash',
          0,
          '10',
          'value',
          owner,
          JSON.stringify(event('7').change)
        );
      old
        .prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('evm', '1', address, 'value', owner, '{"value":"7"}', '0xsamehash', '10');
    } finally {
      old.close();
    }
    const migrated = new MultiChainIndex(filename);
    try {
      expect(await migrated.sync(source('1', '9'))).toEqual({ indexed: 0, progressed: true });
      expect(migrated.getRecord({ ...deployment, resource: 'value', owner })).toEqual({
        value: { value: '7' },
        height: '10',
        transaction: '0xsamehash'
      });
    } finally {
      migrated.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
