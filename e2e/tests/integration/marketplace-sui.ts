import { bcs } from '@mysten/sui/bcs';
import type { SuiTransactionBlockResponse } from '@mysten/sui/client';
import { Transaction, type TransactionArgument } from '@mysten/sui/transactions';
import { createSuiSource } from '@0xobelisk/client/indexer';
import { marketplaceConfig } from '../../guild-marketplace.config';
import { createdObject, localEndpoint, publishSuiApp } from './sui-local-app';
import { weapon, type Market, type WeaponKey } from './marketplace-types';
import { sleep } from './setup';

const statsCodec = bcs.struct('WeaponStats', {
  physical: bcs.struct('PhysicalStats', { armor: bcs.u32(), pierce: bcs.u32() }),
  power: bcs.u64()
});

export async function prepareSuiMarket(dir: string): Promise<Market> {
  const app = await publishSuiApp(
    dir,
    localEndpoint(process.env.DUBHE_SUI_RPC ?? 'http://127.0.0.1:9000'),
    localEndpoint(process.env.DUBHE_SUI_FAUCET ?? 'http://127.0.0.1:9123'),
    marketplaceConfig.name
  );
  const { deployment, sui } = app;
  const [sellerKey, buyerA, buyerB] = await Promise.all([
    app.newOwner(),
    app.newOwner(),
    app.newOwner()
  ]);
  const identities = [sellerKey, buyerA, buyerB];
  const [seller, first, second] = identities.map((identity) => identity.toSuiAddress());
  const owners = new Map(identities.map((identity) => [identity.toSuiAddress(), identity]));
  const storage = new Map<string, string>();
  const init = `${deployment.address}::user_storage_init::init_user_storage` as const;
  const hub = deployment.dappHubId;
  const market = deployment.dappStorageId;
  for (const identity of identities) {
    const result = await app.call(init, [hub, market], identity);
    storage.set(identity.toSuiAddress(), createdObject(result, '::dapp_service::UserStorage'));
  }

  function make(target: string, args: (tx: Transaction) => TransactionArgument[]) {
    const tx = new Transaction();
    tx.moveCall({
      target: (deployment.address + '::' + target) as `${string}::${string}::${string}`,
      arguments: args(tx)
    });
    return tx;
  }

  function keyArgs(tx: Transaction, [season, item]: WeaponKey) {
    return [tx.pure.u32(season), tx.pure.u64(item)];
  }

  async function inspect(target: string, args: Parameters<typeof make>[1]) {
    const r = await sui.devInspectTransactionBlock({
      sender: seller,
      transactionBlock: make(target, args)
    });
    if (r.effects.status.status !== 'success') throw new Error(JSON.stringify(r.effects.status));
    return (r.results?.[0]?.returnValues ?? []).map(([bytes]) => Uint8Array.from(bytes));
  }

  const effectsOptions = { showEffects: true, showObjectChanges: true };

  async function finish(execute: () => Promise<SuiTransactionBlockResponse>, race = false) {
    let result: SuiTransactionBlockResponse;
    try {
      result = await execute();
    } catch (error) {
      if (
        !race ||
        !(error instanceof Error) ||
        !/object.{0,150}(not found|does not exist|deleted|unavailable|not available)/i.test(
          error.message
        )
      )
        throw error;
      // Both buyers submit, but the consumed shared Listing can also be rejected before execution.
      return { ok: false, gas: 0n, transaction: undefined, result: undefined };
    }
    await sui.waitForTransaction({ digest: result.digest });
    if (!result.effects) throw new Error('Missing Sui marketplace effects');
    const costs = result.effects.gasUsed;
    return {
      ok: result.effects.status.status === 'success',
      gas: BigInt(costs.computationCost) + BigInt(costs.storageCost) - BigInt(costs.storageRebate),
      transaction: result.digest,
      result
    };
  }

  function send(actor: string, target: string, args: Parameters<typeof make>[1]) {
    const transaction = make(target, args);
    transaction.setGasBudget(70_000_000);
    return finish(() =>
      sui.signAndExecuteTransaction({
        transaction,
        signer: owners.get(actor)!,
        options: effectsOptions
      })
    );
  }

  const buyArgs = (actor: string, id: string, payment: bigint) => (tx: Transaction) => {
    const [coin] = tx.splitCoins(tx.gas, [payment]);
    return [tx.object(hub), tx.object(market), tx.object(id), tx.object(storage.get(actor)!), coin];
  };

  const [treasuryBytes] = await inspect('marketplace::payment_accounts', (tx) => [
    tx.object(hub),
    tx.object(market)
  ]);
  const treasury = bcs.Address.parse(treasuryBytes);
  const source = createSuiSource({
    client: app.grpc,
    chainId: deployment.chainId,
    packageId: deployment.address,
    frameworkPackageIds: deployment.frameworkPackageIds,
    fromCheckpoint: BigInt(deployment.startHeight),
    resources: marketplaceConfig.resources!,
    structs: marketplaceConfig.structs,
    checkpointsPerPoll: 64
  });
  // Retain canonical pages read before the expiry test crosses an epoch on a short-lived localnet.
  const pages = new Map<bigint, Awaited<ReturnType<typeof source.poll>>>();
  const listingArgs = (id: string) => (tx: Transaction) => [tx.object(market), tx.pure.address(id)];

  return {
    deployment,
    source: {
      ...source,
      async poll(cursor) {
        const cached = pages.get(cursor);
        if (cached) return cached;
        const page = await source.poll(cursor);
        if (page.next > cursor) pages.set(cursor, page);
        return page;
      }
    },
    seller,
    buyers: [first, second],
    treasury,
    async mint(actor, key) {
      const { durability, rarity, name, affixes, stats } = weapon;
      const result = await send(actor, 'inventory::mint', (tx) => [
        tx.object(storage.get(actor)!),
        ...keyArgs(tx, key),
        tx.pure.u32(Number(durability)),
        tx.pure.u8(Number(rarity)),
        tx.pure.vector('u8', Array.from(new TextEncoder().encode(name))),
        tx.pure.vector('u32', affixes.map(Number)),
        tx.pure.u32(Number(stats.physical.armor)),
        tx.pure.u32(Number(stats.physical.pierce)),
        tx.pure.u64(stats.power)
      ]);
      if (!result.ok) throw new Error('Sui mint failed');
    },
    async list(key, price, expiry = 0n) {
      const result = await send(seller, 'marketplace::list', (tx) => [
        tx.object(market),
        tx.object(storage.get(seller)!),
        ...keyArgs(tx, key),
        tx.pure.u64(price),
        tx.pure.u64(expiry)
      ]);
      const order = result.result?.objectChanges?.find(
        (change) =>
          change.type === 'created' && change.objectType.includes('::dapp_service::Listing<')
      );
      if (!result.ok || order?.type !== 'created')
        throw new Error('Sui list failed: ' + JSON.stringify(result.result?.effects?.status));
      return order.objectId;
    },
    buy: (actor, id, payment) => send(actor, 'marketplace::buy', buyArgs(actor, id, payment)),
    async compete(id, payment) {
      const signed = await Promise.all(
        [first, second].map(async (actor) => {
          const transaction = make('marketplace::buy', buyArgs(actor, id, payment));
          transaction.setGasBudget(70_000_000);
          transaction.setSender(actor);
          return owners.get(actor)!.signTransaction(await transaction.build({ client: sui }));
        })
      );
      return Promise.all(
        signed.map(({ bytes, signature }) =>
          finish(
            () =>
              sui.executeTransactionBlock({
                transactionBlock: bytes,
                signature,
                options: effectsOptions
              }),
            true
          )
        )
      );
    },
    cancel: (actor, id) =>
      send(actor, 'marketplace::cancel', (tx) => [
        tx.object(market),
        tx.object(id),
        tx.object(storage.get(seller)!)
      ]),
    expire: (actor, id) =>
      send(actor, 'marketplace::expire', (tx) => [
        tx.object(market),
        tx.object(id),
        tx.object(storage.get(seller)!)
      ]),
    async deadline() {
      for (let attempt = 0; attempt < 120; attempt++) {
        const epoch = await sui.getLatestSuiSystemState();
        const end = BigInt(epoch.epochStartTimestampMs) + BigInt(epoch.epochDurationMs);
        if (end - BigInt(Date.now()) > 5_000n) return end;
        await sleep(500);
      }
      throw new Error('Sui fixture could not find an epoch with time to create a listing');
    },
    async waitForExpiry(deadline) {
      for (let attempt = 0; attempt < 180; attempt++) {
        const current = await sui.getLatestSuiSystemState();
        if (BigInt(current.epochStartTimestampMs) >= deadline) return;
        await sleep(750);
      }
      throw new Error('Sui fixture expects a short local epoch for expiration');
    },
    async inventory(actor, key) {
      const [present, durability, rarity, name, affixes, stats] = await inspect(
        'inventory::read',
        (tx) => [tx.object(storage.get(actor)!), ...keyArgs(tx, key)]
      );
      if (!bcs.bool().parse(present)) return null;
      const parsed = statsCodec.parse(stats);
      return {
        durability: String(bcs.u32().parse(durability)),
        rarity: String(bcs.u8().parse(rarity)),
        name: bcs.string().parse(name),
        affixes: bcs.vector(bcs.u32()).parse(affixes).map(String),
        stats: {
          physical: {
            armor: String(parsed.physical.armor),
            pierce: String(parsed.physical.pierce)
          },
          power: parsed.power
        }
      };
    },
    async listing(id) {
      const [owner, season, item, price, expiry, status] = await inspect(
        'market_listing::get',
        listingArgs(id)
      );
      return {
        seller: bcs.Address.parse(owner),
        season: String(bcs.u32().parse(season)),
        item: bcs.u64().parse(item),
        price: bcs.u64().parse(price),
        expires_at: bcs.u64().parse(expiry),
        status: String(bcs.u8().parse(status))
      };
    },
    async settlement(id) {
      const [present] = await inspect('market_settlement::has', listingArgs(id));
      if (!bcs.bool().parse(present)) return null;
      const [buyer, seller, price, proceeds, framework, dapp, change] = await inspect(
        'market_settlement::get',
        listingArgs(id)
      );
      return {
        buyer: bcs.Address.parse(buyer),
        seller: bcs.Address.parse(seller),
        price: bcs.u64().parse(price),
        seller_amount: bcs.u64().parse(proceeds),
        framework_fee: bcs.u64().parse(framework),
        dapp_fee: bcs.u64().parse(dapp),
        change: bcs.u64().parse(change)
      };
    },
    balance: async (owner) => BigInt((await sui.getBalance({ owner })).totalBalance),
    revenue: async () => {
      const [, bytes] = await inspect('marketplace::payment_accounts', (tx) => [
        tx.object(hub),
        tx.object(market)
      ]);
      return BigInt(bcs.u64().parse(bytes));
    }
  };
}
