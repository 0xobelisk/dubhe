import { createRequire } from 'node:module';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codegen, codegenEvm } from '@0xobelisk/sui-common';
import { createDeploymentManifest } from '@0xobelisk/client/deployment';
import { MultiChainIndex, writeDeploymentManifest } from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { marketplaceConfig } from '../../guild-marketplace.config';
import { prepareEvmMarket } from './marketplace-evm';
import { prepareSuiMarket } from './marketplace-sui';
import { weapon, type Market, type TradeResult, type WeaponKey } from './marketplace-types';
import { sleep } from './setup';

it.runIf(process.env.DUBHE_MARKETPLACE_E2E === '1')(
  'settles, cancels and expires Guild marketplace listings on Sui and EVM',
  async () => {
    const root = path.resolve(__dirname, '../..');
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-market-'));
    const db = path.join(dir, 'market.sqlite');
    let index: MultiChainIndex | undefined = new MultiChainIndex(db);
    try {
      const app = marketplaceConfig.name;
      await Promise.all([
        cp(path.join(root, '../framework/src/dubhe'), path.join(dir, 'src/dubhe'), {
          recursive: true
        }),
        cp(path.join(root, 'src', app), path.join(dir, 'src', app), { recursive: true }),
        cp(path.join(root, 'evm', app), path.join(dir, 'evm', app), { recursive: true })
      ]);
      await Promise.all([
        cp(
          path.join(root, 'src/guild_marketplace/marketplace.move'),
          path.join(dir, 'src', app, 'sources/systems/marketplace.move')
        ),
        cp(
          path.join(root, 'evm/guild_marketplace/GuildMarketplace.sol'),
          path.join(dir, 'evm', app, 'src/GuildMarketplace.sol')
        )
      ]);
      await codegen(dir, marketplaceConfig, 'localnet');
      await codegenEvm(dir, marketplaceConfig);
      const evm = await prepareEvmMarket(dir);
      const markets = [await prepareSuiMarket(dir), evm];
      const manifest = createDeploymentManifest(
        app,
        marketplaceConfig.resources!,
        markets.map((market) => market.deployment),
        marketplaceConfig.structs
      );
      await writeDeploymentManifest(path.join(dir, 'dubhe.deployments.json'), manifest);
      const price = 101n;
      const payment = 120n;
      const item = 9_007_199_254_740_993n;
      const sale = [7, item] as const;
      const expires = [8, item] as const;
      const collision = [9, item] as const;
      const exact = [10, item] as const;
      const eventCount = 23;
      const history = new Map<
        Market,
        {
          sale: string;
          cancel: string;
          expire: string;
          exact: string;
          deadline: string;
          winner: string;
        }
      >();

      async function sync(market: Market, expected: number) {
        let count = 0;
        for (let attempt = 0; attempt < 150; attempt++) {
          const page = await index!.sync(market.source);
          count += page.indexed;
          if (count >= expected) {
            expect(count).toBe(expected);
            return;
          }
          if (!page.progressed) await sleep(150);
        }
        throw new Error(
          market.deployment.chain + ' indexed ' + count + '/' + expected + ' marketplace events'
        );
      }

      const query = (market: Market, resource: string, key: string[], owner?: string) =>
        index!.getRecord({ ...market.deployment, resource, owner, key })?.value ?? null;

      async function assertInventory(market: Market, owner: string, key: WeaponKey, owns: boolean) {
        const value = owns ? weapon : null;
        expect(await market.inventory(owner, key)).toEqual(value);
        expect(query(market, 'weapon', key.map(String), owner)).toEqual(value);
      }

      async function assertListing(
        market: Market,
        id: string,
        key: WeaponKey,
        status: string,
        deadline = '0'
      ) {
        const expected = {
          seller: market.seller,
          season: String(key[0]),
          item: String(key[1]),
          price: String(price),
          expires_at: deadline,
          status
        };
        expect(await market.listing(id)).toEqual(expected);
        expect(query(market, 'market_listing', [id])).toEqual(expected);
      }

      function settlement(market: Market, winner: string, offered = payment) {
        return {
          buyer: winner,
          seller: market.seller,
          price: '101',
          seller_amount: '98',
          framework_fee: '2',
          dapp_fee: '1',
          change: String(offered - price)
        };
      }

      async function checkFinal(market: Market) {
        const ids = history.get(market)!;
        const loser = market.buyers.find((buyer) => buyer !== ids.winner)!;
        await assertInventory(market, market.seller, sale, false);
        await assertInventory(market, ids.winner, sale, true);
        await assertInventory(market, loser, sale, false);
        await assertInventory(market, market.seller, expires, true);
        await assertInventory(market, market.seller, collision, true);
        await assertInventory(market, market.buyers[0], collision, true);
        await assertListing(market, ids.sale, sale, '1');
        await assertListing(market, ids.cancel, collision, '2');
        await assertListing(market, ids.expire, expires, '3', ids.deadline);
        await assertInventory(market, market.seller, exact, false);
        await assertInventory(market, market.buyers[0], exact, true);
        await assertListing(market, ids.exact, exact, '1');
        const exactSettlement = settlement(market, market.buyers[0], price);
        expect(await market.settlement(ids.exact)).toEqual(exactSettlement);
        expect(query(market, 'market_settlement', [ids.exact])).toEqual(exactSettlement);
        expect(await market.settlement(ids.sale)).toEqual(settlement(market, ids.winner));
        expect(query(market, 'market_settlement', [ids.sale])).toEqual(
          settlement(market, ids.winner)
        );
        for (const id of [ids.cancel, ids.expire]) {
          expect(await market.settlement(id)).toBeNull();
          expect(query(market, 'market_settlement', [id])).toBeNull();
        }
      }

      async function funds(market: Market) {
        const accounts = [market.seller, ...market.buyers, market.treasury];
        expect(new Set(accounts).size).toBe(4);
        return {
          amounts: await Promise.all(accounts.map((owner) => market.balance(owner))),
          revenue: await market.revenue()
        };
      }

      async function rejected(
        market: Market,
        actor: string,
        id: string,
        action: () => Promise<TradeResult>,
        state = '0'
      ) {
        const before = await funds(market);
        const result = await action();
        expect(result.ok).toBe(false);
        const after = await funds(market);
        const index = [market.seller, ...market.buyers, market.treasury].indexOf(actor);
        expect(after.amounts).toEqual(
          before.amounts.map((amount, i) => (i === index ? amount - result.gas : amount))
        );
        expect(after.revenue).toBe(before.revenue);
        expect((await market.listing(id))?.status).toBe(state);
        expect(await market.settlement(id)).toBeNull();
      }

      for (const market of markets) {
        await market.mint(market.seller, sale);
        await market.mint(market.seller, expires);
        await market.mint(market.seller, collision);
        await market.mint(market.buyers[0], collision);
        await sync(market, 4);

        const listed = await market.list(sale, price);
        await sync(market, 2);
        await assertListing(market, listed, sale, '0');
        await assertInventory(market, market.seller, sale, false);
        await assertInventory(market, market.seller, expires, true);
        await rejected(market, market.buyers[0], listed, () =>
          market.buy(market.buyers[0], listed, price - 1n)
        );

        const before = await funds(market);
        index.close();
        index = undefined;
        const race = market.compete
          ? await market.compete(listed, payment)
          : await Promise.all(market.buyers.map((buyer) => market.buy(buyer, listed, payment)));
        expect(race.filter((result) => result.ok)).toHaveLength(1);
        const winnerIndex = race.findIndex((result) => result.ok);
        const winner = market.buyers[winnerIndex];
        const after = await funds(market);
        expect(after.amounts).toEqual([
          before.amounts[0] + 98n,
          ...race.map((result, i) => before.amounts[i + 1] - result.gas - (result.ok ? price : 0n)),
          before.amounts[3] + 2n
        ]);
        expect(after.revenue).toBe(before.revenue + 1n);
        index = new MultiChainIndex(db);
        await sync(market, 3);
        expect(await market.settlement(listed)).toEqual(settlement(market, winner));
        expect(query(market, 'market_settlement', [listed])).toEqual(settlement(market, winner));

        const cancel = await market.list(collision, price);
        await sync(market, 2);
        await rejected(market, market.buyers[0], cancel, () =>
          market.buy(market.buyers[0], cancel, payment)
        );
        await rejected(market, market.buyers[0], cancel, () =>
          market.cancel(market.buyers[0], cancel)
        );
        expect((await market.cancel(market.seller, cancel)).ok).toBe(true);
        await sync(market, 2);

        const deadline = await market.deadline();
        const expire = await market.list(expires, price, deadline);
        await sync(market, 2);
        await assertListing(market, expire, expires, '0', String(deadline));
        await market.waitForExpiry(deadline);
        await rejected(market, market.buyers[1], expire, () =>
          market.buy(market.buyers[1], expire, payment)
        );
        expect((await market.expire(market.buyers[1], expire)).ok).toBe(true);
        await sync(market, 2);

        await market.mint(market.seller, exact);
        const exactListing = await market.list(exact, price);
        const beforeExact = await funds(market);
        const paid = await market.buy(market.buyers[0], exactListing, price);
        expect(paid.ok).toBe(true);
        const afterExact = await funds(market);
        expect(afterExact.amounts).toEqual([
          beforeExact.amounts[0] + 98n,
          beforeExact.amounts[1] - paid.gas - price,
          beforeExact.amounts[2],
          beforeExact.amounts[3] + 2n
        ]);
        expect(afterExact.revenue).toBe(beforeExact.revenue + 1n);
        await sync(market, 6);
        history.set(market, {
          sale: listed,
          cancel,
          expire,
          exact: exactListing,
          deadline: String(deadline),
          winner
        });
        await checkFinal(market);
      }

      index.close();
      index = undefined;
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite'
      ) as typeof import('node:sqlite');
      const sqlite = new DatabaseSync(db);
      try {
        for (const market of markets) {
          expect(
            sqlite
              .prepare('SELECT COUNT(*) AS count FROM events WHERE chain = ?')
              .get(market.deployment.chain)
          ).toEqual({ count: eventCount });
        }
        sqlite.exec('DELETE FROM cursors');
      } finally {
        sqlite.close();
      }
      index = new MultiChainIndex(db);
      for (const market of markets) {
        let replayed = 0;
        const source = {
          ...market.source,
          async poll(cursor: bigint) {
            const page = await market.source.poll(cursor);
            replayed += page.events.length;
            return page;
          }
        };
        while (replayed < eventCount) {
          const page = await index.sync(source);
          expect(page.indexed).toBe(0);
          if (!page.progressed) break;
        }
        expect(replayed).toBe(eventCount);
        await checkFinal(market);
      }

      index.close();
      index = new MultiChainIndex(':memory:');
      for (const market of markets) {
        await sync(market, eventCount);
        await checkFinal(market);
      }
    } finally {
      index?.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  360_000
);
