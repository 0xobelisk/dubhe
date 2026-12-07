import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MultiChainIndex } from '@0xobelisk/client/indexer';
import type { NearTransactionOutcome } from '@0xobelisk/client/near';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../guild-billing.config';
import { dubheReceipts, prepareNear } from './near-counter';

it.runIf(process.env.DUBHE_NEAR_BILLING_E2E === '1')(
  'retries a failed NEAR treasury receipt without double settlement',
  async () => {
    const root = path.resolve(__dirname, '../..');
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-near-billing-'));
    const database = path.join(dir, 'billing.sqlite');
    let index = new MultiChainIndex(database);
    try {
      const app = await prepareNear(
        root,
        dir,
        undefined,
        dubheConfig,
        path.join(root, 'near/guild_billing/lib.rs')
      );
      const { owner, payer, deployment, payerContract } = app;
      const contract = app.contract(deployment);
      const treasury = owner.replace(/^ctr-/, 'fee-');
      await contract.write({
        method: 'configure_billing',
        args: { sponsor: payer, treasury, base: '10', byte: '2' }
      });
      const key = ['7', '9007199254740993'] as const;
      const mint = {
        method: 'mint',
        args: {
          key: contract.encodeKey('weapon', key),
          record: contract.encodeRecord('weapon', {
            durability: '25',
            rarity: '4',
            name: 'Dawn',
            affixes: ['7', '23'],
            stats: { physical: { armor: '12', pierce: '15' }, power: '9007199254740997' }
          })
        }
      };
      const receiptBlocks = new Set<number>();
      const sync = async (
        height: number,
        expected: number,
        expectedBilling: Awaited<ReturnType<typeof billing>>
      ) => {
        const fullSource = app.source(deployment, 24, height);
        const selected = [...receiptBlocks]
          .filter((block) => block <= height)
          .sort((a, b) => a - b);
        const source =
          process.env.DUBHE_NEAR_BILLING_FULL_FEED === '1'
            ? fullSource
            : {
                ...fullSource,
                async poll(cursor: bigint) {
                  const block = selected.find((block) => BigInt(block) >= cursor);
                  if (block === undefined) return { next: cursor, events: [] };
                  // Only visit blocks with finalized Dubhe events returned by the fixture transactions.
                  // Each selected block still uses the real finalized feed and normal event parser.
                  return app
                    .source({ ...deployment, startHeight: String(block) }, 1, block)
                    .poll(BigInt(block));
                }
              };
        let count = 0;
        for (;;) {
          const result = await index.sync(source);
          count += result.indexed;
          if (!result.progressed) break;
        }
        expect(count).toBe(expected);
        expect(index.getRecord({ ...deployment, resource: 'dubhe_billing' })?.value).toEqual(
          expectedBilling
        );
      };
      const heights = async (outcome: NearTransactionOutcome) => {
        const blocks = await Promise.all(
          dubheReceipts(outcome, owner).map((receipt) => app.receiptHeight(receipt))
        );
        blocks.forEach((block) => receiptBlocks.add(block));
        return blocks;
      };
      const billing = () => contract.readResource('dubhe_billing');
      const settle = { method: 'settle', gas: 80_000_000_000_000n };

      await expect(contract.write(mint)).rejects.toThrow(/transaction failed/i);
      await heights(await payerContract.write({ method: 'recharge', deposit: 190n }));
      const [mintHeight] = await heights(await contract.write(mint));
      const minted = await billing();
      expect(minted).toMatchObject({ bytes: '35', credit: '110', pending: '80' });
      await heights(await contract.write({ method: 'repair', args: { key, armor: 42 } }));
      expect(await billing()).toMatchObject({
        bytes: '4',
        amount: '18',
        credit: '92',
        pending: '98'
      });
      await heights(await contract.transferResource('weapon', payer, key));
      expect(await contract.readResource('weapon', owner, key)).toBeNull();
      expect(await contract.readResource('weapon', payer, key)).toMatchObject({
        stats: { physical: { armor: '42', pierce: '15' } }
      });
      const charged = await billing();
      await expect(contract.write(mint)).rejects.toThrow(/transaction failed/i);
      await heights(await payerContract.write({ method: 'discard', args: { key } }));
      await heights(await contract.write({ method: 'notice', args: { value: 7 } }));
      expect(await billing()).toEqual(charged);

      const failed = await payerContract.write(settle);
      expect(
        failed.receipts_outcome.some(
          ({ outcome }) =>
            outcome.executor_id === treasury &&
            typeof outcome.status === 'object' &&
            outcome.status !== null &&
            'Failure' in outcome.status
        )
      ).toBe(true);
      const failedHeights = await heights(failed);
      expect(failedHeights).toHaveLength(2);
      const retryable = await billing();
      expect(retryable).toMatchObject({
        kind: '6',
        amount: '178',
        pending: '178',
        settled: '0'
      });
      await app.provisionBillingTreasury(treasury);
      const previous = await app.balance(treasury);
      const paid = await payerContract.write(settle);
      const paidHeights = await heights(paid);
      expect(paidHeights).toHaveLength(2);
      expect(await app.balance(treasury)).toBe(previous + 178n);
      const settled = await billing();
      expect(settled).toMatchObject({
        kind: '3',
        credit: '12',
        pending: '0',
        settled: '178'
      });
      console.log('NEAR Guild billing', {
        account: owner,
        treasury,
        failed: failed.transaction.hash,
        paid: paid.transaction.hash
      });
      await expect(payerContract.write(settle)).rejects.toThrow(/transaction failed/i);
      const end = Math.max(...paidHeights);
      // Exercise restart at earlier receipt boundaries after the chain writes are finalized.
      await sync(mintHeight, 3, minted);
      index.close();
      index = new MultiChainIndex(database);
      await sync(Math.max(...failedHeights), 9, retryable);
      index.close();
      index = new MultiChainIndex(database);
      await sync(end, 2, settled);
      index.close();

      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite'
      ) as typeof import('node:sqlite');
      const sqlite = new DatabaseSync(database);
      sqlite.exec('DELETE FROM cursors');
      sqlite.close();
      index = new MultiChainIndex(database);
      await sync(end, 0, settled);
      index.close();
      index = new MultiChainIndex(':memory:');
      await sync(end, 14, settled);
    } finally {
      index.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  1_500_000
);
