import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bcs } from '@mysten/sui/bcs';
import { Transaction } from '@mysten/sui/transactions';
import { codegen } from '@0xobelisk/sui-common';
import { MultiChainIndex, createSuiSource } from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../guild-billing.config';
import { createdObject, localEndpoint, publishSuiApp } from './sui-local-app';
import { sleep } from './setup';

it.runIf(process.env.DUBHE_SUI_BILLING_E2E === '1')(
  'uses the native Sui V2 credit pool for the Guild billing configuration',
  async () => {
    const root = path.resolve(__dirname, '../..');
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-sui-billing-'));
    const database = path.join(dir, 'billing.sqlite');
    let index = new MultiChainIndex(database);
    try {
      const name = dubheConfig.name;
      const appDir = path.join(dir, 'src', name);
      const system = path.join(appDir, 'sources/systems');
      await mkdir(system, { recursive: true });
      await cp(
        path.join(root, 'src/guild_billing/billing.move'),
        path.join(system, 'billing.move')
      );
      await cp(path.join(root, '../framework/src/dubhe'), path.join(dir, 'src/dubhe'), {
        recursive: true
      });
      const hook = path.join(dir, 'src/dubhe/sources/scripts/deploy_hook.move');
      const original = await readFile(hook, 'utf8');
      const adjusted = original.replace(
        '80_000, 500, ctx.sender(), 3000, ctx);',
        '10, 2, ctx.sender(), 0, ctx);\n    dapp_system::update_default_free_credit(dapp_hub, 0, 0, ctx);'
      );
      expect(adjusted).not.toBe(original);
      await writeFile(hook, adjusted);
      await codegen(dir, dubheConfig, 'localnet');
      const app = await publishSuiApp(
        dir,
        localEndpoint(process.env.DUBHE_SUI_RPC ?? 'http://127.0.0.1:9000'),
        localEndpoint(process.env.DUBHE_SUI_FAUCET ?? 'http://127.0.0.1:9123'),
        name
      );
      const { sui, deployment, address: treasury } = app;
      const [sponsor, player, buyer] = await Promise.all([
        app.newOwner(),
        app.newOwner(),
        app.newOwner()
      ]);
      const hub = deployment.dappHubId;
      const dapp = deployment.dappStorageId;
      const init = `${deployment.address}::user_storage_init::init_user_storage` as const;
      const ownerStorage = createdObject(
        await app.call(init, [hub, dapp], player),
        '::dapp_service::UserStorage'
      );
      const buyerStorage = createdObject(
        await app.call(init, [hub, dapp], buyer),
        '::dapp_service::UserStorage'
      );
      const owner = player.toSuiAddress();
      const recipient = buyer.toSuiAddress();
      const key = ['7', '9007199254740993'];
      const source = createSuiSource({
        client: app.grpc,
        chainId: deployment.chainId,
        packageId: deployment.address,
        frameworkPackageIds: deployment.frameworkPackageIds,
        fromCheckpoint: BigInt(deployment.startHeight),
        resources: dubheConfig.resources!,
        structs: dubheConfig.structs,
        billing: true,
        checkpointsPerPoll: 64
      });
      async function send(
        method: string,
        signer: typeof player,
        args: (tx: Transaction) => Parameters<Transaction['moveCall']>[0]['arguments']
      ) {
        const transaction = new Transaction();
        transaction.setGasBudget(70_000_000);
        transaction.moveCall({
          target: `${deployment.address}::billing::${method}`,
          arguments: args(transaction)
        });
        const result = await sui.signAndExecuteTransaction({
          transaction,
          signer,
          options: { showEffects: true }
        });
        await sui.waitForTransaction({ digest: result.digest });
        return result.effects?.status.status;
      }
      const mint = (tx: Transaction) => [
        tx.object(hub),
        tx.object(dapp),
        tx.object(ownerStorage),
        tx.pure.u32(7),
        tx.pure.u64(key[1])
      ];
      const balance = async () => {
        const tx = new Transaction();
        tx.moveCall({
          target: `${deployment.address}::billing::balance`,
          arguments: [tx.object(dapp)]
        });
        const result = await sui.devInspectTransactionBlock({
          sender: owner,
          transactionBlock: tx
        });
        return result.results?.[0]?.returnValues?.map(([value]) =>
          String(bcs.u256().parse(Uint8Array.from(value)))
        );
      };
      const funds = async () => BigInt((await sui.getBalance({ owner: treasury })).totalBalance);
      const sync = async (expected: number) => {
        let count = 0;
        for (let i = 0; i < 150; i++) {
          const page = await index.sync(source);
          count += page.indexed;
          if (count === expected) break;
          if (!page.progressed) await sleep(200);
        }
        expect(count).toBe(expected);
        const book = index.getRecord({ ...source.deployment, resource: 'dubhe_billing' })?.value;
        expect(await balance()).toEqual([book?.credit, book?.settled]);
      };

      expect(await send('mint', player, mint)).toBe('failure');
      const treasuryBefore = await funds();
      expect(
        await send('recharge', sponsor, (tx) => [
          tx.object(hub),
          tx.object(dapp),
          tx.splitCoins(tx.gas, [190n])[0]
        ])
      ).toBe('success');
      expect(await funds()).toBe(treasuryBefore + 190n);
      expect(await send('mint', player, mint)).toBe('success');
      expect(await balance()).toEqual(['110', '80']);
      await sync(6);
      index.close();

      // Native Sui V2 meters a named field. Durability is a 4-byte Move field.
      expect(await send('repair', player, (tx) => [...mint(tx)!, tx.pure.u32(42)])).toBe('success');
      expect(await balance()).toEqual(['92', '98']);
      expect(
        await send('transfer', player, (tx) => [
          tx.object(hub),
          tx.object(dapp),
          tx.object(ownerStorage),
          tx.object(buyerStorage),
          tx.pure.u32(7),
          tx.pure.u64(key[1])
        ])
      ).toBe('success');
      expect(await send('mint', player, mint)).toBe('failure');
      expect(await balance()).toEqual(['12', '178']);
      expect(await funds()).toBe(treasuryBefore + 190n);
      index = new MultiChainIndex(database);
      await sync(7);
      const weapon = { ...source.deployment, resource: 'weapon', key };
      expect(index.getRecord({ ...weapon, owner })).toBeNull();
      expect(index.getRecord({ ...weapon, owner: recipient })?.value.durability).toBe('42');
      index.close();
      index = new MultiChainIndex(':memory:');
      await sync(13);
      const income = index.getHistory({ ...source.deployment, resource: 'dubhe_billing_activity' });
      expect(
        income.map(
          ({ change }) => change.kind === 'set' && [change.value.kind, change.value.amount]
        )
      ).toEqual([
        ['2', '80'],
        ['2', '18'],
        ['2', '80'],
        ['1', '190']
      ]);
    } finally {
      index.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  240_000
);
