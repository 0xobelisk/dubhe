import { Address, xdr } from '@stellar/stellar-sdk';
import { expect } from 'vitest';
import { dubheConfig } from '../../guild-inventory.config';
import type { Fixture, Item } from './guild-inventory.test';
import { prepareStellar, retryStellarRead, verifyStellarArchive } from './stellar-counter';

export async function prepareStellarGuild(
  root: string,
  dir: string,
  indexUrl: string
): Promise<Fixture> {
  const endpoint = new URL(process.env.DUBHE_STELLAR_RPC ?? 'http://127.0.0.1:8000/rpc');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))
    throw new Error(
      'The Stellar Guild archive fixture needs a local network with short persistent TTL'
    );

  const app = await prepareStellar(root, dir, indexUrl, dubheConfig);
  const { owner, deployment } = app;
  const contract = app.contract(deployment);
  const recipient = await app.fundedSigner(deployment);
  const resource = 'weapon';
  const address = (id: string) => Address.fromString(id).toScVal();
  const wireKey = (key: Item) => contract.encodeKey(resource, key)!;
  const longLived = xdr.ScVal.scvU32(4_096);
  await contract.write('keep_alive', [longLived]);

  const extendRecord = async (id: string, key: Item) => {
    await contract.write('keep_record', [address(id), wireKey(key), longLived]);
  };

  return {
    deployment,
    owner,
    recipient: recipient.owner,
    source: app.source(deployment),
    async mint(key, value) {
      return (
        await contract.write('mint', [
          address(owner),
          wireKey(key),
          contract.encodeRecord(resource, value)
        ])
      ).transaction;
    },
    async beforeRepair(key, other, value, index) {
      await extendRecord(owner, other);
      const archive = await verifyStellarArchive(app, index, { resource, key, value });
      console.info(
        'Stellar Guild record expired after ledger ' +
          archive.archivedAfter +
          ' and was restored at ledger ' +
          archive.restoredAt +
          ' by ' +
          archive.transaction
      );
    },
    async repair(key, armor) {
      return (
        await contract.write('repair', [
          address(owner),
          wireKey(key),
          xdr.ScVal.scvU32(Number(armor))
        ])
      ).transaction;
    },
    async transfer(key) {
      const transferred = await contract.transferResource(resource, recipient.owner, key);
      await extendRecord(recipient.owner, key);
      return transferred.transaction;
    },
    async rejectNonOwner(key) {
      await expect(
        recipient.contract.write('dubhe_transfer', [
          xdr.ScVal.scvSymbol(resource),
          address(owner),
          wireKey(key),
          address(recipient.owner)
        ])
      ).rejects.toThrow(/simulation|auth|stellar transaction .*failed/i);
    },
    read: (id, key) => retryStellarRead(() => contract.readResource(resource, id, key)),
    query: (id, key) => contract.query(resource, id, key)
  };
}
