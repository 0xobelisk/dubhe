import { expect } from 'vitest';
import { dubheConfig } from '../../guild-inventory.config';
import type { Fixture } from './guild-inventory.test';
import { dubheReceipts, prepareNear } from './near-counter';

export async function prepareNearGuild(
  root: string,
  dir: string,
  indexUrl: string
): Promise<Fixture> {
  const app = await prepareNear(root, dir, indexUrl, dubheConfig);
  const { deployment, owner, payer: recipient } = app;
  const contract = app.contract(deployment);
  const resource = 'weapon';
  const repairedAt = new Map<string, number>();
  return {
    deployment,
    owner,
    recipient,
    source: app.source(deployment, 24),
    sourceThroughRepair(transaction) {
      const height = repairedAt.get(transaction);
      if (height === undefined) throw new Error('Missing NEAR repair receipt height');
      return app.source(deployment, 24, height);
    },
    async mint(key, record) {
      return (
        await contract.write({
          method: 'mint',
          args: {
            key: contract.encodeKey(resource, key),
            record: contract.encodeRecord(resource, record)
          }
        })
      ).transaction.hash;
    },
    async mintPair(firstKey, firstRecord, secondKey, secondRecord) {
      const outcome = await contract.write({
        method: 'mint_pair',
        args: {
          first_key: contract.encodeKey(resource, firstKey),
          first_record: contract.encodeRecord(resource, firstRecord),
          second_key: contract.encodeKey(resource, secondKey),
          second_record: contract.encodeRecord(resource, secondRecord)
        },
        gas: 100_000_000_000_000n
      });
      const receipts = dubheReceipts(outcome, deployment.address);
      expect(receipts).toHaveLength(2);
      const ordered = await Promise.all(
        receipts.map(async (receipt) => ({
          id: receipt.id,
          height: await app.receiptHeight(receipt)
        }))
      );
      ordered.sort((a, b) => a.height - b.height);
      expect(ordered[0].height).toBeLessThan(ordered[1].height);
      return {
        transaction: outcome.transaction.hash,
        firstSource: app.source(deployment, 24, ordered[0].height),
        secondSource: app.source(deployment, 24, ordered[1].height),
        firstReceipt: ordered[0].id,
        secondReceipt: ordered[1].id
      };
    },
    async repair(key, armor) {
      const outcome = await contract.write({
        method: 'repair',
        args: { key, armor: Number(armor) }
      });
      const [receipt] = dubheReceipts(outcome, deployment.address);
      if (!receipt) throw new Error('Missing NEAR repair receipt');
      repairedAt.set(outcome.transaction.hash, await app.receiptHeight(receipt));
      return outcome.transaction.hash;
    },
    async transfer(key) {
      return (await contract.transferResource(resource, recipient, key)).transaction.hash;
    },
    async rejectNonOwner(key) {
      await expect(
        app.payerContract.transferResource(resource, 'non-owner-target', key)
      ).rejects.toThrow('NEAR transaction failed');
    },
    read: (address, key) => contract.readResource(resource, address, key),
    query: (address, key) => contract.query(resource, address, key)
  };
}
