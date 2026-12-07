import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ContractFactory, JsonRpcProvider, Wallet, type Signer } from 'ethers';
import { billingResource, codegenEvm } from '@0xobelisk/sui-common';
import { createClient, createEvmRpc, createIndexClient } from '@0xobelisk/client/evm';
import { createDeploymentManifest } from '@0xobelisk/client/deployment';
import {
  createEvmSource,
  createIndexServer,
  MultiChainIndex,
  readDeploymentManifest,
  writeDeploymentManifest
} from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../guild-billing.config';
import { localEndpoint } from './sui-local-app';

const run = promisify(execFile);
const enabled = process.env.DUBHE_GUILD_BILLING_E2E;

it.runIf(!!enabled)(
  'charges Guild writes and pays the Dubhe treasury',
  async () => {
    const testnetId =
      enabled === 'sepolia' ? '11155111' : enabled === 'base-sepolia' ? '84532' : undefined;
    const publicRun = testnetId !== undefined;
    const endpoint = publicRun
      ? process.env.DUBHE_BILLING_TESTNET_RPC
      : localEndpoint(process.env.DUBHE_EVM_RPC ?? 'http://127.0.0.1:8545');
    if (!endpoint) throw new Error('Missing billing testnet RPC');
    const provider = new JsonRpcProvider(endpoint, undefined, { cacheTimeout: -1 });
    const rpc = createEvmRpc(endpoint);
    const chainId = (await provider.getNetwork()).chainId.toString();
    if (publicRun && chainId !== testnetId)
      throw new Error('Billing testnet RPC serves the wrong chain');
    const locals = publicRun ? [] : await provider.listAccounts();
    const sponsor = publicRun
      ? new Wallet(process.env.DUBHE_BILLING_TESTNET_KEY ?? '', provider)
      : locals[0];
    const player = publicRun ? sponsor : locals[1];
    const recipient = publicRun ? Wallet.createRandom().address : locals[2].address;
    const treasury = publicRun ? process.env.DUBHE_BILLING_TESTNET_TREASURY : locals[3].address;
    if (!treasury || treasury.toLowerCase() === (await sponsor.getAddress()).toLowerCase())
      throw new Error('A separate treasury is required');
    if (publicRun && (await provider.getBalance(await sponsor.getAddress())) === 0n)
      throw new Error('Billing deployer needs test ETH');

    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-guild-billing-'));
    const database = path.join(dir, 'billing.sqlite');
    let index = new MultiChainIndex(database);
    try {
      await codegenEvm(dir, dubheConfig);
      const project = path.join(dir, 'evm', dubheConfig.name);
      await copyFile(
        path.resolve(__dirname, '../../evm/guild_billing/BilledGuild.sol'),
        path.join(project, 'src/BilledGuild.sol')
      );
      const compiler = process.env.DUBHE_SOLC_BIN ? ['--use', process.env.DUBHE_SOLC_BIN] : [];
      await run(process.env.DUBHE_FORGE_BIN ?? 'forge', ['build', '--root', project, ...compiler]);
      const { abi, bytecode } = JSON.parse(
        await readFile(path.join(project, 'out/BilledGuild.sol/BilledGuild.json'), 'utf8')
      );
      const factory = new ContractFactory(abi, bytecode.object, sponsor);
      const baseFee = 10n;
      const byteFee = 2n;
      const contract = await factory.deploy(treasury, baseFee, byteFee);
      const publication = (await contract.deploymentTransaction()!.wait())!;
      const address = await contract.getAddress();
      const resources = { ...dubheConfig.resources, dubhe_billing: billingResource };
      const { structs } = dubheConfig;
      const manifestPath = path.join(dir, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        manifestPath,
        createDeploymentManifest(
          dubheConfig.name,
          resources,
          [
            {
              chain: 'evm',
              chainId,
              address,
              startHeight: String(publication.blockNumber),
              transaction: publication.hash,
              billing: {
                mode: 'developer_pays',
                asset: 'native',
                treasury,
                baseFee: String(baseFee),
                byteFee: String(byteFee)
              }
            }
          ],
          structs
        )
      );
      const [deployment] = (await readDeploymentManifest(manifestPath)).deployments;
      if (deployment.chain !== 'evm' || !deployment.billing)
        throw new Error('Missing EVM billing deployment');
      expect(deployment.billing.treasury).toBe(
        (await contract.getFunction('dubheTreasury')()).toLowerCase()
      );
      expect(deployment.billing.baseFee).toBe(String(await contract.getFunction('dubheBaseFee')()));
      expect(deployment.billing.byteFee).toBe(String(await contract.getFunction('dubheByteFee')()));
      const source = createEvmSource({
        rpc,
        chainId,
        address,
        resources,
        structs,
        fromBlock: BigInt(deployment.startHeight),
        confirmations: 0n,
        blocksPerPoll: publicRun ? 100n : undefined
      });
      const client = async (signer: Signer) =>
        createClient({
          rpc,
          chainId,
          resources,
          structs,
          signer: {
            address: await signer.getAddress(),
            sendTransaction: async ({ to, data, value }) =>
              (
                await signer.sendTransaction({
                  to,
                  data,
                  value,
                  ...(publicRun ? {} : { gasLimit: 3_000_000n })
                })
              ).hash
          }
        }).contract(address);
      const app = await client(sponsor);
      const guild = await client(player);
      const owner = await player.getAddress();
      const key = ['7', '9007199254740993'];
      const repair = { name: 'repair', inputs: ['u32', 'u64', 'u32'], args: [...key, '42'] };
      const mint = {
        name: 'mint',
        inputs: ['u32', 'u64', 'string'],
        args: [...key, 'Dawn']
      };
      const indexedBilling = () =>
        index.getRecord({
          ...source.deployment,
          resource: 'dubhe_billing'
        })?.value;
      const billing = () => app.readResource('dubhe_billing');
      const getBalance = async (actor: string) =>
        BigInt(await rpc<string>('eth_getBalance', [actor, 'latest']));
      const queryWeapon = (actor: string) =>
        index.getRecord({
          ...source.deployment,
          resource: 'weapon',
          owner: actor,
          key
        })?.value ?? null;
      const sync = async (expected: number) => {
        let events = 0;
        for (let i = 0; i < 80; i++) {
          const result = await index.sync(source);
          events += result.indexed;
          if (!result.progressed) break;
        }
        expect(events).toBe(expected);
      };

      if (!publicRun) await expect(guild.write(mint)).rejects.toThrow();
      const recharge = await app.write({ name: 'dubheRecharge' }, { value: 190n });
      await guild.write(mint);
      expect(await billing()).toMatchObject({ bytes: '35', credit: '110', pending: '80' });
      await sync(3);
      expect(indexedBilling()).toEqual(await billing());
      index.close();

      const repaired = await guild.write(repair);
      expect(await billing()).toMatchObject({
        bytes: '4',
        amount: '18',
        credit: '92',
        pending: '98'
      });
      const repairedWeapon = await guild.readResource('weapon', owner, key);
      expect(repairedWeapon).toMatchObject({ stats: { physical: { armor: '42', pierce: '15' } } });
      if (!publicRun) {
        await expect(
          guild.write({
            name: 'transferWeapon',
            inputs: ['address', 'u32', 'u64'],
            args: [owner, ...key]
          })
        ).rejects.toThrow();
      }
      await guild.write({
        name: 'transferWeapon',
        inputs: ['address', 'u32', 'u64'],
        args: [recipient, ...key]
      });
      expect(await billing()).toMatchObject({ bytes: '35', credit: '12', pending: '178' });
      if (!publicRun) {
        const before = await billing();
        await expect(guild.write(mint)).rejects.toThrow();
        expect(await guild.readResource('weapon', owner, key)).toBeNull();
        expect(await billing()).toEqual(before);
      }
      await app.write({ name: 'setNotice', inputs: ['u32'], args: ['7'] });
      const beforeTreasury = await getBalance(treasury);
      const payment = await guild.write({ name: 'dubheSettle' });
      expect(await getBalance(treasury)).toBe(beforeTreasury + 178n);
      expect(await getBalance(address)).toBe(12n);
      expect(await billing()).toMatchObject({
        kind: '3',
        amount: '178',
        credit: '12',
        pending: '0',
        settled: '178'
      });
      index = new MultiChainIndex(database);
      await sync(7);
      expect(indexedBilling()).toEqual(await billing());
      expect(queryWeapon(owner)).toBeNull();
      expect(queryWeapon(recipient)).toEqual(repairedWeapon);
      if (!publicRun) {
        const buyer = await client(locals[2]);
        const before = await billing();
        await buyer.write({ name: 'discard', inputs: ['u32', 'u64'], args: key });
        expect(await billing()).toEqual(before);
        await sync(1);

        await app.write({ name: 'dubheRecharge' }, { value: 200n });
        await guild.write(mint);
        await buyer.write(mint);
        const beforeCollision = await billing();
        const senderBefore = await guild.readResource('weapon', owner, key);
        const recipientBefore = await guild.readResource('weapon', recipient, key);
        await expect(
          guild.write({
            name: 'transferWeapon',
            inputs: ['address', 'u32', 'u64'],
            args: [recipient, ...key]
          })
        ).rejects.toThrow(/revert/i);
        expect(await billing()).toEqual(beforeCollision);
        expect(await guild.readResource('weapon', owner, key)).toEqual(senderBefore);
        expect(await guild.readResource('weapon', recipient, key)).toEqual(recipientBefore);
        await buyer.write({ name: 'discard', inputs: ['u32', 'u64'], args: key });
        await app.write({ name: 'dubheRefund', inputs: ['u256'], args: ['52'] });
        expect(await billing()).toMatchObject({ kind: '4', credit: '0', pending: '160' });
        const secondPayment = await getBalance(treasury);
        await guild.write({ name: 'dubheSettle' });
        expect(await getBalance(treasury)).toBe(secondPayment + 160n);
        expect(await getBalance(address)).toBe(0n);
        await sync(8);
      }

      index.close();
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite'
      ) as typeof import('node:sqlite');
      const sqlite = new DatabaseSync(database);
      sqlite.exec('DELETE FROM cursors');
      sqlite.close();
      index = new MultiChainIndex(database);
      await sync(0);
      expect(indexedBilling()).toEqual(await billing());
      index.close();
      index = new MultiChainIndex(':memory:');
      await sync(publicRun ? 10 : 19);
      expect(indexedBilling()).toEqual(await billing());
      expect(queryWeapon(recipient)).toEqual(publicRun ? repairedWeapon : null);
      const query = { ...source.deployment, resource: 'dubhe_billing' };
      const first = index.getHistory(query, 1);
      expect(first[0].change).toMatchObject({ kind: 'set', value: { kind: '3' } });
      const rest = index.getHistory(query, 50, first[0].cursor);
      expect(rest).toHaveLength(publicRun ? 4 : 9);
      expect(rest.at(-1)?.change).toMatchObject({
        kind: 'set',
        value: { kind: '1', amount: '190' }
      });
      if (!publicRun) {
        const http = createIndexServer(index);
        try {
          await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
          const listener = http.address();
          if (!listener || typeof listener === 'string')
            throw new Error('Index HTTP server failed');
          const history = createIndexClient(`http://127.0.0.1:${listener.port}/record`);
          expect(await history.getHistory(query, { limit: 1 })).toEqual(first);
          expect(await history.getHistory(query, { before: first[0].cursor })).toEqual(rest);
          expect(await history.getHistory({ ...query, chainId: '9999' })).toEqual([]);
        } finally {
          await new Promise<void>((resolve, reject) =>
            http.close((error) => (error ? reject(error) : resolve()))
          );
        }
      }
      if (publicRun) {
        console.log({
          address,
          treasury,
          recharge: recharge.transactionHash,
          repair: repaired.transactionHash,
          settlement: payment.transactionHash
        });
      }
    } finally {
      index.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  300_000
);

it.runIf(!!process.env.DUBHE_BILLING_VERIFY_DEPLOY_TX)(
  'rebuilds the public Guild billing index from confirmed deployment and settlement receipts',
  async () => {
    const rpc = createEvmRpc(process.env.DUBHE_BILLING_TESTNET_RPC!);
    const chainId = BigInt(await rpc<string>('eth_chainId')).toString();
    const depositTx = process.env.DUBHE_BILLING_VERIFY_DEPLOY_TX!;
    const settleTx = process.env.DUBHE_BILLING_VERIFY_SETTLE_TX!;
    const treasury = process.env.DUBHE_BILLING_TESTNET_TREASURY!;
    const deploy = await rpc<{ status: string; contractAddress: string; blockNumber: string }>(
      'eth_getTransactionReceipt',
      [depositTx]
    );
    const settle = await rpc<{ status: string; to: string; blockNumber: string }>(
      'eth_getTransactionReceipt',
      [settleTx]
    );
    expect(deploy.status).toBe('0x1');
    expect(settle.status).toBe('0x1');
    expect(settle.to).toBe(deploy.contractAddress);
    const address = deploy.contractAddress;
    const resources = { ...dubheConfig.resources, dubhe_billing: billingResource };
    const { structs } = dubheConfig;
    const sdk = createClient({ rpc, chainId, resources, structs }).contract(address);
    const before = '0x' + (BigInt(settle.blockNumber) - 1n).toString(16);
    const balance = async (block: string) =>
      BigInt(await rpc<string>('eth_getBalance', [treasury, block]));
    expect((await balance(settle.blockNumber)) - (await balance(before))).toBe(178n);
    const billing = await sdk.readResource('dubhe_billing');
    expect(billing).toMatchObject({ settled: '178', credit: '12', pending: '0' });
    const maxHeight = BigInt(settle.blockNumber);
    const history = new Map<
      bigint,
      Awaited<ReturnType<ReturnType<typeof createEvmSource>['poll']>>
    >();
    const source = createEvmSource({
      rpc,
      chainId,
      address,
      resources,
      structs,
      fromBlock: BigInt(deploy.blockNumber),
      blocksPerPoll: 100n,
      confirmations: 0n
    });
    const bounded = {
      ...source,
      async poll(cursor: bigint) {
        if (cursor > maxHeight) return { next: cursor, events: [] };
        const page = history.get(cursor) ?? (await source.poll(cursor));
        history.set(cursor, page);
        return page;
      }
    };
    for (let pass = 0; pass < 2; pass++) {
      const index = new MultiChainIndex(':memory:');
      try {
        let events = 0;
        for (;;) {
          const page = await index.sync(bounded);
          events += page.indexed;
          if (!page.progressed) break;
        }
        expect(events).toBe(10);
        expect(index.getRecord({ ...source.deployment, resource: 'dubhe_billing' })?.value).toEqual(
          billing
        );
      } finally {
        index.close();
      }
    }
    console.log({ deploy: depositTx, settlement: settleTx, address, treasury });
  },
  120_000
);
