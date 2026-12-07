import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Dubhe } from '@0xobelisk/aptos-client';
import { createClient } from '@0xobelisk/client/aptos';
import { createAptosSource, MultiChainIndex } from '@0xobelisk/client/indexer';
import { billingResource, codegenAptos } from '@0xobelisk/sui-common';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../guild-billing.config';
import { compileAptosApp } from './aptos-local-app';
import { localEndpoint } from './sui-local-app';

it.runIf(process.env.DUBHE_APTOS_BILLING_E2E === '1')(
  'bills Guild writes in Aptos octas',
  async () => {
    const config = {
      networkType: 'localnet' as const,
      fullnodeUrls: [
        localEndpoint(process.env.DUBHE_APTOS_RPC ?? 'http://127.0.0.1:8080/v1').replace(/\/$/, '')
      ],
      faucetUrl: localEndpoint(process.env.DUBHE_APTOS_FAUCET ?? 'http://127.0.0.1:8081').replace(
        /\/$/,
        ''
      )
    };
    const sponsor = new Dubhe(config);
    const player = new Dubhe(config);
    const other = new Dubhe(config);
    const treasury = new Dubhe(config).getAddress().toString();
    const owner = player.getAddress().toString();
    const recipient = other.getAddress().toString();
    const { chain_id } = await sponsor.client().getLedgerInfo();
    if (chain_id === 1 || chain_id === 2)
      throw new Error('Aptos billing fixture requires localnet');
    for (const wallet of [sponsor, player, other])
      await wallet.requestFaucet(wallet.getAddress(), 1_000_000_000);
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-aptos-billing-'));
    const database = path.join(dir, 'billing.sqlite');
    let index = new MultiChainIndex(database);
    try {
      const name = dubheConfig.name;
      await codegenAptos(dir, dubheConfig);
      const project = path.join(dir, 'aptos', name);
      await copyFile(
        path.resolve(__dirname, '../../aptos/guild_billing/inventory.move'),
        path.join(project, 'sources/inventory.move')
      );
      const { metadataBytes, byteCode } = await compileAptosApp(
        project,
        name,
        sponsor.getAddress()
      );
      const resources = { ...dubheConfig.resources, dubhe_billing: billingResource };
      const options = { chainId: String(chain_id), resources, structs: dubheConfig.structs };
      const publisher = createClient({ sdk: sponsor, ...options });
      const publication = await publisher.deploy(metadataBytes, byteCode);
      const contract = publisher.contract(publication.address);
      const guild = createClient({ sdk: player, ...options }).contract(publication.address);
      const buyer = createClient({ sdk: other, ...options }).contract(publication.address);
      const source = createAptosSource({
        ...options,
        address: publication.address,
        client: sponsor.aptosInteractor,
        fromVersion: publication.version
      });
      const key = [7, '9007199254740993'] as const;
      const lookupKey = ['7', key[1]] as const;
      const mint = { module: 'inventory', method: 'mint', args: [...key, [68, 97, 119, 110]] };
      const billing = () => contract.readResource('dubhe_billing');
      const indexed = () =>
        index.getRecord({ ...source.deployment, resource: 'dubhe_billing' })?.value;
      const balances = async (address: string) => {
        const [balance] = await sponsor.viewFunction({
          contractAddress: '0x1',
          moduleName: 'coin',
          funcName: 'balance',
          typeArguments: ['0x1::aptos_coin::AptosCoin'],
          params: [address]
        });
        return BigInt(String(balance));
      };
      const sync = async (expected: number) => {
        let count = 0;
        for (let i = 0; i < 120; i++) {
          const page = await index.sync(source);
          count += page.indexed;
          if (!page.progressed) break;
        }
        expect(count).toBe(expected);
      };

      await contract.write({
        module: 'resource_dubhe_billing',
        method: 'configure',
        args: [treasury, 10, 2]
      });
      const [vault] = await sponsor.viewFunction({
        contractAddress: publication.address,
        moduleName: 'resource_dubhe_billing',
        funcName: 'vault_address',
        params: []
      });
      await expect(guild.write(mint)).rejects.toThrow(/abort|simulate/i);
      await contract.write({ module: 'resource_dubhe_billing', method: 'recharge', args: [190] });
      await guild.write(mint);
      expect(await billing()).toMatchObject({ bytes: '35', credit: '110', pending: '80' });
      await sync(3);
      expect(indexed()).toEqual(await billing());
      index.close();

      await guild.write({ module: 'inventory', method: 'repair', args: [...key, 42] });
      expect(await billing()).toMatchObject({
        bytes: '4',
        amount: '18',
        credit: '92',
        pending: '98'
      });
      await guild.transferResource('weapon', recipient, lookupKey);
      expect(await guild.readResource('weapon', owner, lookupKey)).toBeNull();
      const record = await guild.readResource('weapon', recipient, lookupKey);
      expect(record).toMatchObject({ stats: { physical: { armor: '42', pierce: '15' } } });
      const before = await billing();
      await expect(guild.write(mint)).rejects.toThrow(/abort|simulate/i);
      expect(await billing()).toEqual(before);
      await buyer.write({ module: 'inventory', method: 'discard', args: [...key] });
      await contract.write({ module: 'inventory', method: 'set_notice', args: [42] });
      expect(await billing()).toEqual(before);

      const previousTreasury = await balances(treasury);
      await guild.write({ module: 'resource_dubhe_billing', method: 'settle' });
      expect(await balances(treasury)).toBe(previousTreasury + 178n);
      expect(await balances(String(vault))).toBe(12n);
      index = new MultiChainIndex(database);
      await sync(8);
      expect(indexed()).toEqual(await billing());
      index.close();
      index = new MultiChainIndex(':memory:');
      await sync(11);
      expect(indexed()).toEqual(await billing());
    } finally {
      index.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  350_000
);
