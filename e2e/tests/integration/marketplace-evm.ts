import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { ContractFactory, JsonRpcProvider, isError, type TransactionReceipt } from 'ethers';
import { createClient, createEvmRpc } from '@0xobelisk/client/evm';
import { createEvmSource } from '@0xobelisk/client/indexer';
import { marketplaceConfig } from '../../guild-marketplace.config';
import { localEndpoint } from './sui-local-app';
import { weapon, type Market } from './marketplace-types';

const run = promisify(execFile);

export async function prepareEvmMarket(dir: string): Promise<Market> {
  const endpoint = localEndpoint(process.env.DUBHE_EVM_RPC ?? 'http://127.0.0.1:8545');
  const rpc = createEvmRpc(endpoint);
  const provider = new JsonRpcProvider(endpoint);
  const [admin, seller, first, second] = await provider.listAccounts();
  const chainId = (await provider.getNetwork()).chainId.toString();
  const project = path.join(dir, 'evm', marketplaceConfig.name);
  const compiler = process.env.DUBHE_SOLC_BIN ? ['--use', process.env.DUBHE_SOLC_BIN] : [];
  await run(process.env.DUBHE_FORGE_BIN ?? 'forge', ['build', '--root', project, ...compiler]);
  const artifact = JSON.parse(
    await readFile(path.join(project, 'out/GuildMarketplace.sol/GuildMarketplace.json'), 'utf8')
  );
  const contract = await new ContractFactory(
    artifact.abi,
    artifact.bytecode.object,
    admin
  ).deploy();
  const publication = (await contract.deploymentTransaction()!.wait())!;
  const address = await contract.getAddress();
  const clients = new Map(
    [admin, seller, first, second].map((signer) => [signer.address.toLowerCase(), signer])
  );
  const { resources = {}, structs } = marketplaceConfig;
  const app = createClient({ rpc, chainId, resources, structs }).contract(address);

  async function action(actor: string, method: string, args: unknown[], value = 0n) {
    const signer = clients.get(actor)!;
    const data = contract.interface.encodeFunctionData(method, args);
    const transaction = await signer.sendTransaction({
      to: address,
      data,
      value,
      gasLimit: 3_000_000n
    });
    let receipt: TransactionReceipt;
    try {
      receipt = (await transaction.wait())!;
    } catch (error) {
      if (!isError(error, 'CALL_EXCEPTION') || !error.receipt) throw error;
      receipt = error.receipt;
    }
    return { ok: receipt.status === 1, transaction: receipt.hash, gas: receipt.fee, receipt };
  }

  async function latestMs() {
    const { timestamp } = await rpc<{ timestamp: string }>('eth_getBlockByNumber', [
      'latest',
      false
    ]);
    return BigInt(timestamp) * 1_000n;
  }

  return {
    deployment: {
      chain: 'evm',
      chainId,
      address: address.toLowerCase(),
      startHeight: String(publication.blockNumber),
      transaction: publication.hash
    },
    source: createEvmSource({
      rpc,
      chainId,
      address,
      fromBlock: BigInt(publication.blockNumber),
      resources,
      structs,
      confirmations: 0n
    }),
    seller: seller.address.toLowerCase(),
    buyers: [first.address.toLowerCase(), second.address.toLowerCase()],
    treasury: admin.address.toLowerCase(),
    async mint(actor, key) {
      const { durability, rarity, name, affixes, stats } = weapon;
      const result = await action(actor, 'mint', [
        ...key,
        durability,
        rarity,
        name,
        affixes,
        [[stats.physical.armor, stats.physical.pierce], stats.power]
      ]);
      if (!result.ok) throw new Error('EVM mint failed');
    },
    async list(key, price, expiry = 0n) {
      const result = await action(seller.address.toLowerCase(), 'list', [...key, price, expiry]);
      if (!result.ok) throw new Error('EVM list failed');
      for (const log of result.receipt.logs) {
        const event = contract.interface.parseLog(log);
        if (event?.name === 'DubheSet_market_listing') return String(event.args[0]).toLowerCase();
      }
      throw new Error('EVM list emitted no listing');
    },
    buy: (actor, id, payment) => action(actor, 'buy', [id], payment),
    cancel: (actor, id) => action(actor, 'cancel', [id]),
    expire: (actor, id) => action(actor, 'expire', [id]),
    deadline: async () => (await latestMs()) + 15_000n,
    async waitForExpiry(deadline) {
      await rpc('evm_setNextBlockTimestamp', [Number((deadline + 1_000n) / 1_000n)]);
      await rpc('evm_mine', []);
    },
    inventory: (owner, [season, item]) =>
      app.readResource('weapon', owner, [String(season), String(item)]),
    listing: (id) => app.readResource('market_listing', undefined, [id]),
    settlement: (id) => app.readResource('market_settlement', undefined, [id]),
    balance: async (actor) => BigInt(await rpc<string>('eth_getBalance', [actor, 'latest'])),
    revenue: async () => {
      const [tracked, balance] = await Promise.all([
        contract.getFunction('dappRevenue').staticCall(),
        rpc<string>('eth_getBalance', [address, 'latest'])
      ]);
      if (tracked !== BigInt(balance))
        throw new Error('Escrowed marketplace fees do not reconcile');
      return tracked as bigint;
    }
  };
}
