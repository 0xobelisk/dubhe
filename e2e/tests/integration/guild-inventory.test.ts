import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import { codegen, codegenEvm } from '@0xobelisk/sui-common';
import {
  createClient as createEvmClient,
  createEvmRpc,
  type IndexedRecord,
  type RecordValue
} from '@0xobelisk/client/evm';
import {
  assertDeploymentSchema,
  createDeploymentManifest,
  type DeploymentEntry
} from '@0xobelisk/client/deployment';
import {
  createEvmSource,
  createIndexClient,
  createIndexServer,
  createSuiSource,
  MultiChainIndex,
  readDeploymentManifest,
  writeDeploymentManifest,
  type EventSource
} from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../guild-inventory.config';
import { createdObject, localEndpoint, publishSuiApp } from './sui-local-app';
import { prepareAptosGuild } from './aptos-guild';
import { prepareSolanaGuild } from './solana-guild';
import { prepareNearGuild } from './near-guild';
import { prepareStellarGuild } from './stellar-guild';
import { prepareAptos } from './aptos-counter';
import { sleep } from './setup';

const root = path.resolve(__dirname, '../..');
const resources = dubheConfig.resources!;
const structs = dubheConfig.structs!;
const run = promisify(execFile);
export type Item = readonly [season: string, item: string];
type Values = {
  durability: string;
  rarity: string;
  name: string;
  affixes: string[];
  stats: { physical: { armor: string; pierce: string }; power: string };
};
const weaponStats = bcs.struct('WeaponStats', {
  physical: bcs.struct('PhysicalStats', { armor: bcs.u32(), pierce: bcs.u32() }),
  power: bcs.u64()
});

export interface Fixture {
  deployment: DeploymentEntry;
  source: EventSource;
  owner: string;
  recipient: string;
  mint(key: Item, values: Values): Promise<string>;
  mintPair?(
    first: Item,
    firstRecord: Values,
    second: Item,
    secondRecord: Values
  ): Promise<{
    transaction: string;
    firstSource: EventSource;
    secondSource: EventSource;
    firstReceipt: string;
    secondReceipt: string;
  }>;
  beforeRepair?(key: Item, other: Item, value: Values, index: MultiChainIndex): Promise<void>;
  repair(key: Item, armor: string): Promise<string>;
  sourceThroughRepair?(transaction: string): EventSource;
  transfer(key: Item): Promise<string>;
  rejectNonOwner(key: Item): Promise<void>;
  assertRollback?(key: Item): Promise<string>;
  read(owner: string, key: Item): Promise<RecordValue | null>;
  query?(owner: string, key: Item): Promise<IndexedRecord | null>;
}

async function prepareSui(dir: string): Promise<Fixture> {
  const app = await publishSuiApp(
    dir,
    localEndpoint(process.env.DUBHE_SUI_RPC ?? 'http://127.0.0.1:9000'),
    localEndpoint(process.env.DUBHE_SUI_FAUCET ?? 'http://127.0.0.1:9123'),
    dubheConfig.name
  );
  const { deployment, call, sui, signer } = app;
  const recipient = await app.newOwner();
  const init = `${deployment.address}::user_storage_init::init_user_storage` as const;
  const shared = [deployment.dappHubId, deployment.dappStorageId];
  const from = createdObject(await call(init, shared), '::dapp_service::UserStorage');
  const to = createdObject(await call(init, shared, recipient), '::dapp_service::UserStorage');
  const target = (name: string) => `${deployment.address}::inventory::${name}` as const;
  const prepare = (
    name: string,
    objects: string[],
    [season, item]: Item,
    args: (tx: Transaction) => ReturnType<Transaction['pure']['u32']>[] = () => []
  ) => {
    const tx = new Transaction();
    tx.moveCall({
      target: target(name),
      arguments: [
        ...objects.map((id) => tx.object(id)),
        tx.pure.u32(Number(season)),
        tx.pure.u64(item),
        ...args(tx)
      ]
    });
    return tx;
  };
  const send = async (
    name: string,
    objects: string[],
    key: Item,
    args?: Parameters<typeof prepare>[3]
  ) => {
    const res = await sui.signAndExecuteTransaction({
      transaction: prepare(name, objects, key, args),
      signer,
      options: { showEffects: true }
    });
    expect(res.effects?.status.status, JSON.stringify(res.effects?.status)).toBe('success');
    await sui.waitForTransaction({ digest: res.digest });
    return res.digest;
  };
  return {
    deployment,
    source: createSuiSource({
      client: app.grpc,
      chainId: deployment.chainId,
      packageId: deployment.address,
      frameworkPackageIds: deployment.frameworkPackageIds,
      resources,
      structs,
      fromCheckpoint: BigInt(deployment.startHeight),
      checkpointsPerPoll: 64
    }),
    owner: app.address,
    recipient: recipient.toSuiAddress(),
    mint: (key, value) =>
      send('mint', [from], key, (tx) => [
        tx.pure.u32(Number(value.durability)),
        tx.pure.u8(Number(value.rarity)),
        tx.pure.vector('u8', Array.from(new TextEncoder().encode(value.name))),
        tx.pure.vector('u32', value.affixes.map(Number)),
        tx.pure.u32(Number(value.stats.physical.armor)),
        tx.pure.u32(Number(value.stats.physical.pierce)),
        tx.pure.u64(value.stats.power)
      ]),
    repair: (key, armor) => send('repair', [from], key, (tx) => [tx.pure.u32(Number(armor))]),
    transfer: (key) => send('transfer_weapon', [from, to], key),
    async rejectNonOwner(key) {
      const result = await sui.devInspectTransactionBlock({
        sender: recipient.toSuiAddress(),
        transactionBlock: prepare('transfer_weapon', [from, to], key)
      });
      expect(result.effects.status.status).toBe('failure');
    },
    async read(owner, key) {
      const result = await sui.devInspectTransactionBlock({
        sender: owner,
        transactionBlock: prepare('read', [owner === app.address ? from : to], key)
      });
      expect(result.effects.status.status, JSON.stringify(result.effects.status)).toBe('success');
      const [present, durability, rarity, name, affixes, stats] =
        result.results?.[0]?.returnValues ?? [];
      if (!bcs.bool().parse(Uint8Array.from(present[0]))) return null;
      const parsed = weaponStats.parse(Uint8Array.from(stats[0]));
      return {
        durability: bcs.u32().parse(Uint8Array.from(durability[0])).toString(),
        rarity: bcs.u8().parse(Uint8Array.from(rarity[0])).toString(),
        name: bcs.string().parse(Uint8Array.from(name[0])),
        affixes: bcs.vector(bcs.u32()).parse(Uint8Array.from(affixes[0])).map(String),
        stats: {
          physical: {
            armor: parsed.physical.armor.toString(),
            pierce: parsed.physical.pierce.toString()
          },
          power: parsed.power
        }
      };
    }
  };
}

async function compileEvm(dir: string): Promise<string> {
  const project = path.join(dir, 'evm', dubheConfig.name);
  const compiler = process.env.DUBHE_SOLC_BIN ? ['--use', process.env.DUBHE_SOLC_BIN] : [];
  await run(process.env.DUBHE_FORGE_BIN ?? 'forge', ['build', '--root', project, ...compiler], {
    timeout: 120_000
  });
  const artifact = JSON.parse(
    await readFile(path.join(project, 'out/GuildInventory.sol/GuildInventory.json'), 'utf8')
  );
  return artifact.bytecode.object;
}

async function prepareEvm(
  bytecode: string,
  indexUrl: string,
  endpoint: string,
  finalized = false
): Promise<Fixture> {
  const rpc = createEvmRpc(localEndpoint(endpoint), (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(20_000) })
  );
  const [owner, recipient] = await rpc<string[]>('eth_accounts');
  if (!owner || !recipient)
    throw new Error('The EVM fixture requires two funded local dev accounts');
  const chainId = BigInt(await rpc<string>('eth_chainId')).toString();
  const client = createEvmClient({
    chainId,
    rpc,
    resources,
    structs,
    indexUrl,
    signer: { address: owner, sendTransaction: (tx) => rpc<string>('eth_sendTransaction', [tx]) }
  });
  const result = await client.deploy(bytecode);
  const address = result.deployment.address;
  const contract = client.contract(address);
  const recipientContract = createEvmClient({
    chainId,
    rpc,
    resources,
    structs,
    signer: {
      address: recipient,
      sendTransaction: (tx) => rpc<string>('eth_sendTransaction', [tx])
    }
  }).contract(address);
  return {
    deployment: {
      chain: 'evm',
      chainId,
      address,
      transaction: result.transaction,
      startHeight: result.block.toString()
    },
    source: createEvmSource({
      rpc,
      chainId,
      address,
      fromBlock: result.block,
      resources,
      structs,
      ...(finalized ? {} : { confirmations: 0n })
    }),
    owner,
    recipient,
    mint: async (key, value) =>
      (
        await contract.write({
          name: 'mint',
          inputs: ['u32', 'u64', 'u32', 'u8', 'string', 'uint32[]', '((uint32,uint32),uint64)'],
          args: [
            ...key,
            value.durability,
            value.rarity,
            value.name,
            value.affixes,
            [[value.stats.physical.armor, value.stats.physical.pierce], value.stats.power]
          ]
        })
      ).transactionHash,
    repair: async (key, armor) =>
      (
        await contract.write({
          name: 'repair',
          inputs: ['u32', 'u64', 'u32'],
          args: [...key, armor]
        })
      ).transactionHash,
    transfer: async (key) =>
      (
        await contract.write({
          name: 'transferWeapon',
          inputs: ['address', 'u32', 'u64'],
          args: [recipient, ...key]
        })
      ).transactionHash,
    async rejectNonOwner(key) {
      await expect(
        recipientContract.write({
          name: 'transferWeapon',
          inputs: ['address', 'u32', 'u64'],
          args: [owner, ...key]
        })
      ).rejects.toThrow(/revert/);
    },
    read: (owner, key) => contract.readResource('weapon', owner, key),
    query: (owner, key) => contract.query('weapon', owner, key)
  };
}

const includeSuiEvm = process.env.DUBHE_GUILD_E2E === '1';
const includeAptos = process.env.DUBHE_GUILD_APTOS_E2E === '1';
const includeSolana = process.env.DUBHE_GUILD_SOLANA_E2E === '1';
const includeNear = process.env.DUBHE_GUILD_NEAR_E2E === '1';
const includeStellar = process.env.DUBHE_GUILD_STELLAR_E2E === '1';

it.runIf(includeAptos)(
  'preserves unkeyed Aptos Counter deployments and indexing',
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-aptos-counter-'));
    const index = new MultiChainIndex(':memory:');
    try {
      const counter = await prepareAptos(
        root,
        dir,
        '',
        localEndpoint(process.env.DUBHE_APTOS_RPC ?? 'http://127.0.0.1:8080/v1'),
        localEndpoint(process.env.DUBHE_APTOS_FAUCET ?? 'http://127.0.0.1:8081')
      );
      const contract = counter.contract(counter.deployment);
      await contract.write({ module: 'counter', method: 'inc' });
      expect(await contract.readResource('value', counter.owner)).toEqual({ value: '1' });
      expect((await index.sync(counter.source(counter.deployment))).indexed).toBe(1);
      expect(
        index.getRecord({ ...counter.deployment, resource: 'value', owner: counter.owner })?.value
      ).toEqual({ value: '1' });
    } finally {
      index.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  240_000
);

it.runIf(includeSuiEvm || includeAptos || includeSolana || includeNear || includeStellar)(
  'updates and transfers exactly one keyed Guild weapon and replays without duplicating it',
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-guild-'));
    const db = path.join(dir, 'index.sqlite');
    let index: MultiChainIndex | undefined = new MultiChainIndex(db);
    const server = createIndexServer({ getRecord: (query) => index?.getRecord(query) ?? null });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const socket = server.address();
      if (!socket || typeof socket === 'string') throw new Error('Index did not bind');
      const indexUrl = `http://127.0.0.1:${socket.port}/record`;
      const query = createIndexClient(indexUrl);
      const app = dubheConfig.name;
      const fixtures: Fixture[] = [];
      if (includeSuiEvm) {
        await Promise.all([
          cp(path.join(root, '../framework/src/dubhe'), path.join(dir, 'src/dubhe'), {
            recursive: true
          }),
          cp(path.join(root, 'src', app), path.join(dir, 'src', app), { recursive: true }),
          cp(path.join(root, 'evm', app), path.join(dir, 'evm', app), { recursive: true })
        ]);
        await codegen(dir, dubheConfig, 'localnet');
        await codegenEvm(dir, dubheConfig);
        const bytecode = await compileEvm(dir);
        fixtures.push(
          await prepareSui(dir),
          await prepareEvm(bytecode, indexUrl, process.env.DUBHE_EVM_RPC ?? 'http://127.0.0.1:8545')
        );
        if (process.env.DUBHE_GUILD_POLKADOT_RPC) {
          fixtures.push(
            await prepareEvm(bytecode, indexUrl, process.env.DUBHE_GUILD_POLKADOT_RPC, true)
          );
        }
      }
      if (includeAptos) fixtures.push(await prepareAptosGuild(root, dir, indexUrl));
      if (includeSolana) fixtures.push(await prepareSolanaGuild(root, dir, indexUrl));
      if (includeStellar) fixtures.push(await prepareStellarGuild(root, dir, indexUrl));
      // Run NEAR first after deploying it last to limit idle public blocks in its backfill.
      if (includeNear) fixtures.unshift(await prepareNearGuild(root, dir, indexUrl));
      const entries = fixtures.map((f) => f.deployment);
      const file = path.join(dir, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        file,
        createDeploymentManifest(app, resources, entries, structs)
      );
      const manifest = await readDeploymentManifest(file);
      expect(manifest.deployments).toEqual(entries);
      assertDeploymentSchema(manifest, app, resources, structs);
      expect(() =>
        assertDeploymentSchema(manifest, app, resources, {
          ...structs,
          PhysicalStats: { ...structs.PhysicalStats, armor: 'u64' }
        })
      ).toThrow('schema');
      const first = ['7', '9007199254740993'] as const;
      const other = ['8', first[1]] as const;
      const blade: Values = {
        durability: '29',
        rarity: '4',
        name: 'Dawnblade',
        affixes: ['91', '7', '91'],
        stats: { physical: { armor: '16', pierce: '23' }, power: '9007199254740997' }
      };
      const shield: Values = {
        durability: '55',
        rarity: '2',
        name: 'Guild Shield',
        affixes: [],
        stats: { physical: { armor: '30', pierce: '0' }, power: '8' }
      };
      const repaired = (i: number): Values => ({
        ...blade,
        stats: { ...blade.stats, physical: { ...blade.stats.physical, armor: (90 + i).toString() } }
      });
      const projected = (f: Fixture, owner: string, key: Item) =>
        query.getRecord({ ...f.deployment, resource: 'weapon', owner, key });
      const assertProjection = async (
        f: Fixture,
        owner: string,
        key: Item,
        expected: Values | null
      ) => {
        const record = await projected(f, owner, key);
        expect(record?.value ?? null).toEqual(expected);
        if (f.query) expect(await f.query(owner, key)).toEqual(record);
      };
      const assertRecord = async (
        f: Fixture,
        owner: string,
        key: Item,
        expected: Values | null
      ) => {
        expect(await f.read(owner, key)).toEqual(expected);
        await assertProjection(f, owner, key, expected);
      };
      const sync = async (fixture: Fixture, expected: number, source = fixture.source) => {
        let count = 0;
        const deadline = Date.now() + 180_000;
        while (Date.now() < deadline) {
          const result = await index!.sync(source);
          count += result.indexed;
          if (count >= expected) {
            expect(count).toBe(expected);
            return;
          }
          if (!result.progressed) await sleep(200);
        }
        throw new Error(`${fixture.deployment.chain} indexed ${count}/${expected} events`);
      };
      const transfers = new Map<Fixture, string>();
      const batches = new Map<Fixture, Awaited<ReturnType<NonNullable<Fixture['mintPair']>>>>();
      for (const [i, f] of fixtures.entries()) {
        if (f.mintPair && f.sourceThroughRepair) {
          const batch = await f.mintPair(first, blade, other, shield);
          // Capture the on-chain states before backfilling the public receipt feed.
          // This keeps later writes from adding idle blocks during each index wait.
          expect(await f.read(f.owner, first)).toEqual(blade);
          const repair = await f.repair(first, (90 + i).toString());
          const chainState = await Promise.all([
            f.read(f.owner, first),
            f.read(f.owner, other),
            f.read(f.recipient, first)
          ]);
          expect(chainState).toEqual([repaired(i), shield, null]);
          await f.rejectNonOwner(first);
          index!.close();
          index = undefined;
          transfers.set(f, await f.transfer(first));
          index = new MultiChainIndex(db);

          batches.set(f, batch);
          await sync(f, 1, batch.firstSource);
          expect(await projected(f, f.owner, first)).toMatchObject({
            transaction: batch.transaction,
            receipt: batch.firstReceipt
          });
          expect(await projected(f, f.owner, other)).toBeNull();
          index!.close();
          index = new MultiChainIndex(db);
          await sync(f, 1, batch.secondSource);
          expect(await projected(f, f.owner, other)).toMatchObject({
            transaction: batch.transaction,
            receipt: batch.secondReceipt
          });
          await assertProjection(f, f.owner, first, blade);
          await sync(f, 1, f.sourceThroughRepair(repair));
          await assertProjection(f, f.owner, first, repaired(i));
          await assertProjection(f, f.owner, other, shield);
          await assertProjection(f, f.recipient, first, null);
          expect(
            await query.getRecord({ ...f.deployment, resource: 'weapon', owner: f.owner })
          ).toBeNull();
          continue;
        }
        await f.mint(first, blade);
        await f.mint(other, shield);
        await sync(f, 2);
        await assertRecord(f, f.owner, first, blade);
        await f.beforeRepair?.(first, other, blade, index!);
        await f.repair(first, (90 + i).toString());
        await sync(f, 1);
        await assertRecord(f, f.owner, first, repaired(i));
        await assertRecord(f, f.owner, other, shield);
        await assertRecord(f, f.recipient, first, null);
        await f.rejectNonOwner(first);
        expect(
          await query.getRecord({ ...f.deployment, resource: 'weapon', owner: f.owner })
        ).toBeNull();
      }

      index.close();
      index = undefined;
      const rolledBack = new Map<Fixture, string>();
      for (const f of fixtures) {
        if (f.assertRollback) rolledBack.set(f, await f.assertRollback(first));
        if (!transfers.has(f)) transfers.set(f, await f.transfer(first));
      }
      index = new MultiChainIndex(db);
      for (const [i, f] of fixtures.entries()) {
        await sync(f, 2);
        expect((await index.sync(f.source)).indexed).toBe(0);
        await assertRecord(f, f.owner, first, null);
        await assertRecord(f, f.recipient, first, repaired(i));
        await assertRecord(f, f.owner, other, shield);
        await assertRecord(f, f.recipient, other, null);
        expect((await projected(f, f.recipient, first))?.transaction).toBe(transfers.get(f));
      }

      // Rewind only the cursor to model replay of already committed native events.
      index.close();
      index = undefined;
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite'
      ) as typeof import('node:sqlite');
      const sqlite = new DatabaseSync(db);
      try {
        const events = sqlite.prepare(
          'SELECT record_key, change_json FROM events WHERE chain = ? AND chain_id = ? AND transaction_id = ? ORDER BY event_index, rowid'
        );
        for (const f of fixtures) {
          const batch = batches.get(f);
          if (batch) {
            const receipts = sqlite
              .prepare(
                'SELECT event_id, event_index FROM events WHERE chain = ? AND chain_id = ? AND deployment = ? AND transaction_id = ? ORDER BY event_id'
              )
              .all(
                f.deployment.chain,
                f.deployment.chainId,
                f.deployment.address,
                batch.transaction
              );
            expect(receipts).toEqual(
              [batch.firstReceipt, batch.secondReceipt].sort().map((event_id) => ({
                event_id,
                event_index: 0
              }))
            );
          }
          const failed = rolledBack.get(f);
          if (failed)
            expect(events.all(f.deployment.chain, f.deployment.chainId, failed)).toEqual([]);
          expect(events.all(f.deployment.chain, f.deployment.chainId, transfers.get(f)!)).toEqual([
            { record_key: JSON.stringify(first), change_json: JSON.stringify({ kind: 'delete' }) },
            {
              record_key: JSON.stringify(first),
              change_json: expect.stringContaining('"kind":"set"')
            }
          ]);
          sqlite
            .prepare(
              'UPDATE cursors SET next_height = ? WHERE chain = ? AND chain_id = ? AND deployment = ?'
            )
            .run(
              f.deployment.startHeight,
              f.deployment.chain,
              f.deployment.chainId,
              f.deployment.address
            );
        }
      } finally {
        sqlite.close();
      }
      index = new MultiChainIndex(db);
      for (const [i, f] of fixtures.entries()) {
        let reachedTransfer = false;
        const replay: EventSource = {
          ...f.source,
          async poll(cursor) {
            const page = await f.source.poll(cursor);
            reachedTransfer ||= page.events.some((event) => event.transaction === transfers.get(f));
            return page;
          }
        };
        const deadline = Date.now() + 180_000;
        while (!reachedTransfer && Date.now() < deadline) {
          const result = await index.sync(replay);
          expect(result.indexed).toBe(0);
          if (!result.progressed) break;
        }
        expect(reachedTransfer, f.deployment.chain + ' replay did not reach the transfer').toBe(
          true
        );
        await assertRecord(f, f.owner, first, null);
        await assertRecord(f, f.recipient, first, repaired(i));
        await assertRecord(f, f.owner, other, shield);
        console.info(
          `${f.deployment.chain} / ${f.deployment.chainId} Guild transfer ${transfers.get(
            f
          )} replayed with zero duplicate events`
        );
      }

      index.close();
      index = new MultiChainIndex(':memory:');
      for (const [i, f] of fixtures.entries()) {
        await sync(f, 5);
        await assertRecord(f, f.owner, first, null);
        await assertRecord(f, f.owner, other, shield);
        await assertRecord(f, f.recipient, first, repaired(i));
        await assertRecord(f, f.recipient, other, null);
        expect((await projected(f, f.recipient, first))?.transaction).toBe(transfers.get(f));
      }
    } finally {
      index?.close();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  includeNear ? 1_200_000 : includeStellar ? 660_000 : 480_000
);
