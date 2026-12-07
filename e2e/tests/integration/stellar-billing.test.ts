import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Address, Keypair, StrKey, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { MultiChainIndex } from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../guild-billing.config';
import { prepareStellar, retryStellarRead, verifyStellarArchive } from './stellar-counter';

it.runIf(process.env.DUBHE_STELLAR_BILLING_E2E === '1')(
  'restores archived Stellar billing balances before settling Guild fees',
  async () => {
    const root = path.resolve(__dirname, '../..');
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-stellar-billing-'));
    const database = path.join(dir, 'billing.sqlite');
    let index = new MultiChainIndex(database);
    try {
      const treasury = Keypair.random().publicKey();
      const app = await prepareStellar(root, dir, undefined, dubheConfig, {
        source: path.join(root, 'stellar/guild_billing/lib.rs'),
        treasury
      });
      const { deployment, owner, server } = app;
      const contract = app.contract(deployment);
      const player = await app.fundedSigner(deployment);
      const buyer = await app.fundedSigner(deployment);
      const address = (id: string) => Address.fromString(id).toScVal();
      const key = ['7', '9007199254740993'] as const;
      const wireKey = contract.encodeKey('weapon', key)!;
      const payload = contract.encodeRecord('weapon', {
        durability: '25',
        rarity: '4',
        name: 'Dawn',
        affixes: ['7', '23'],
        stats: { physical: { armor: '12', pierce: '15' }, power: '9007199254740997' }
      });
      const source = app.source(deployment);
      const treasuryBalance = async () => {
        const key = xdr.LedgerKey.account(
          new xdr.LedgerKeyAccount({
            accountId: xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(treasury))
          })
        );
        const { entries } = await server.getLedgerEntries(key);
        if (entries[0]?.val.type !== 'account') throw new Error('Missing Stellar treasury account');
        return BigInt(String(entries[0].val.account.balance));
      };
      const billing = () => retryStellarRead(() => contract.readResource('dubhe_billing'));
      const sync = async (expected: number) => {
        let count = 0;
        for (let n = 0; n < 120; n++) {
          const page = await index.sync(source);
          count += page.indexed;
          if (count === expected) break;
          if (!page.progressed) await new Promise((resolve) => setTimeout(resolve, 400));
        }
        expect(count).toBe(expected);
        expect(index.getRecord({ ...deployment, resource: 'dubhe_billing' })?.value).toEqual(
          await billing()
        );
      };

      await contract.write('keep_alive', [xdr.ScVal.scvU32(4096)]);
      const mint = [address(player.owner), wireKey, payload];
      await expect(player.contract.write('mint', mint)).rejects.toThrow();
      await contract.write('recharge', [address(owner), nativeToScVal(190n, { type: 'i128' })]);
      await player.contract.write('mint', mint);
      expect(await billing()).toMatchObject({ bytes: '35', credit: '110', pending: '80' });
      await player.contract.write('repair', [address(player.owner), wireKey, xdr.ScVal.scvU32(42)]);
      expect(await billing()).toMatchObject({
        bytes: '4',
        amount: '18',
        credit: '92',
        pending: '98'
      });
      await player.contract.transferResource('weapon', buyer.owner, key);
      expect(await contract.readResource('weapon', player.owner, key)).toBeNull();
      expect(await contract.readResource('weapon', buyer.owner, key)).toMatchObject({
        stats: { physical: { armor: '42', pierce: '15' } }
      });
      const before = (await billing())!;
      await expect(player.contract.write('mint', mint)).rejects.toThrow();
      await buyer.contract.write('discard', [address(buyer.owner), wireKey]);
      await contract.write('notice', [xdr.ScVal.scvU32(7)]);
      expect(await billing()).toEqual(before);
      await sync(10);
      index.close();
      index = new MultiChainIndex(database);
      await verifyStellarArchive(app, index, {
        resource: 'dubhe_billing',
        global: true,
        value: before
      });

      const funded = await treasuryBalance();
      await player.contract.write('settle', [address(player.owner)]);
      expect(await treasuryBalance()).toBe(funded + 178n);
      expect(await billing()).toMatchObject({ settled: '178', credit: '12', pending: '0' });
      await sync(1);
      index.close();
      index = new MultiChainIndex(':memory:');
      await sync(11);
    } finally {
      index.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  540_000
);
