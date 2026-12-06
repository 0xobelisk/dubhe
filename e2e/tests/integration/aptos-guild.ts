import { cp } from 'node:fs/promises';
import path from 'node:path';
import { Dubhe } from '@0xobelisk/aptos-client';
import { createClient } from '@0xobelisk/client/aptos';
import { createAptosSource } from '@0xobelisk/client/indexer';
import { codegenAptos } from '@0xobelisk/sui-common';
import { expect } from 'vitest';
import { dubheConfig } from '../../guild-inventory.config';
import { compileAptosApp } from './aptos-local-app';
import type { Fixture, Item } from './guild-inventory.test';
import { localEndpoint } from './sui-local-app';

export async function prepareAptosGuild(
  root: string,
  dir: string,
  indexUrl: string
): Promise<Fixture> {
  const rpc = localEndpoint(process.env.DUBHE_APTOS_RPC ?? 'http://127.0.0.1:8080/v1');
  const faucet = localEndpoint(process.env.DUBHE_APTOS_FAUCET ?? 'http://127.0.0.1:8081');
  const sdkConfig = {
    networkType: 'localnet' as const,
    fullnodeUrls: [rpc.replace(/\/$/, '')],
    faucetUrl: faucet.replace(/\/$/, '')
  };
  const sdk = new Dubhe(sdkConfig);
  const { chain_id } = await sdk.client().getLedgerInfo();
  if (chain_id === 1 || chain_id === 2) throw new Error('Guild fixture requires an Aptos localnet');
  const chainId = String(chain_id);
  const recipientSdk = new Dubhe(sdkConfig);
  const payer = sdk.getAddress();
  await sdk.requestFaucet(payer, 1_000_000_000);
  await recipientSdk.requestFaucet(recipientSdk.getAddress(), 100_000_000);
  const recipient = recipientSdk.getAddress().toString();
  const app = dubheConfig.name;
  const project = path.join(dir, 'aptos', app);
  await codegenAptos(dir, dubheConfig);
  await cp(
    path.join(root, 'aptos', app, 'sources/inventory.move'),
    path.join(project, 'sources/inventory.move')
  );
  const { metadataBytes, byteCode } = await compileAptosApp(project, app, payer);

  const resources = dubheConfig.resources!;
  const structs = dubheConfig.structs!;
  const config = { chainId, resources, structs, indexUrl };
  const client = createClient({ sdk, ...config });
  const publication = await client.deploy(metadataBytes, byteCode);
  const owner = publication.address;
  const contract = client.contract(owner);
  const other = createClient({ sdk: recipientSdk, ...config }).contract(owner);
  const keyArgs = ([season, item]: Item) => [Number(season), item];
  const keyInput = ([season, item]: Item) => [season, BigInt(item)] as const;

  return {
    owner,
    recipient,
    deployment: {
      chain: 'aptos',
      chainId,
      address: owner,
      startHeight: publication.version.toString(),
      transaction: publication.transaction
    },
    source: createAptosSource({
      client: sdk.aptosInteractor,
      chainId,
      address: owner,
      fromVersion: publication.version,
      resources,
      structs,
      transactionsPerPoll: 2
    }),
    mint: async (key, value) =>
      (
        await contract.write({
          module: 'inventory',
          method: 'mint',
          args: [
            ...keyArgs(key),
            Number(value.durability),
            Number(value.rarity),
            Array.from(new TextEncoder().encode(value.name)),
            value.affixes.map(Number),
            Number(value.stats.physical.armor),
            Number(value.stats.physical.pierce),
            value.stats.power
          ]
        })
      ).transaction,
    repair: async (key, armor) =>
      (
        await contract.write({
          module: 'inventory',
          method: 'repair',
          args: [...keyArgs(key), Number(armor)]
        })
      ).transaction,
    transfer: async (key) =>
      (await contract.transferResource('weapon', recipient, keyInput(key))).transaction,
    async rejectNonOwner(key) {
      await expect(other.transferResource('weapon', owner, keyInput(key))).rejects.toThrow(
        /abort|E_MISSING/i
      );
    },
    read: (owner, key) => contract.readResource('weapon', owner, keyInput(key)),
    query: (owner, key) => contract.query('weapon', owner, keyInput(key))
  };
}
