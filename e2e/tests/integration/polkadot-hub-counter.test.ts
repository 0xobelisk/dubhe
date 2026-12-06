import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Wallet } from 'ethers';
import {
  createDeploymentManifest,
  getDeployment,
  type EvmDeployment
} from '@0xobelisk/client/deployment';
import { createClient, createEvmRpc, type EvmSigner } from '@0xobelisk/client/evm';
import {
  createEvmSource,
  createIndexServer,
  MultiChainIndex,
  readDeploymentManifest,
  writeDeploymentManifest
} from '@0xobelisk/client/indexer';
import { codegenEvm } from '@0xobelisk/sui-common';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../counter64.config';
import { sleep } from './setup';

const run = promisify(execFile);
const resources = dubheConfig.resources!;
const root = path.resolve(__dirname, '../..');
const paseoChainId = '420420417';

function isLoopback(url: URL) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function rpcFor(url: URL) {
  return createEvmRpc(url.href, (input, init) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(20_000) })
  );
}

function signForNetwork(wallet: Wallet, rpc: ReturnType<typeof rpcFor>): EvmSigner {
  return {
    address: wallet.address,
    async sendTransaction(tx) {
      const [nonce, gasPrice, gas] = await Promise.all([
        rpc<string>('eth_getTransactionCount', [wallet.address, 'pending']),
        rpc<string>('eth_gasPrice'),
        rpc<string>('eth_estimateGas', [{ from: tx.from, to: tx.to, data: tx.data }])
      ]);
      const sequence = Number(BigInt(nonce));
      if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('Invalid signer nonce');
      const signed = await wallet.signTransaction({
        to: tx.to,
        data: tx.data,
        chainId: BigInt(tx.chainId),
        type: 0,
        nonce: sequence,
        gasPrice: BigInt(gasPrice),
        gasLimit: (BigInt(gas) * 125n + 99n) / 100n
      });
      return rpc<string>('eth_sendRawTransaction', [signed]);
    }
  };
}

it.runIf(process.env.DUBHE_POLKADOT_E2E === '1')(
  'deploys one u64 Counter to Anvil and Polkadot Hub and resumes each network independently',
  async () => {
    const local = new URL(process.env.DUBHE_EVM_RPC ?? 'http://127.0.0.1:8545');
    const hub = new URL(process.env.DUBHE_POLKADOT_RPC ?? 'https://eth-rpc-testnet.polkadot.io');
    const localHub = isLoopback(hub);
    const hubId = process.env.DUBHE_POLKADOT_CHAIN_ID ?? paseoChainId;
    if (
      !isLoopback(local) ||
      local.protocol !== 'http:' ||
      (localHub ? hub.protocol !== 'http:' : hub.protocol !== 'https:' || hubId !== paseoChainId)
    ) {
      throw new Error('Use a loopback Anvil node and a local Hub or HTTPS Paseo endpoint');
    }
    const localRpc = rpcFor(local);
    const hubRpc = rpcFor(hub);
    const [localId, actualHubId] = await Promise.all([
      localRpc<string>('eth_chainId').then((id) => BigInt(id).toString()),
      hubRpc<string>('eth_chainId').then((id) => BigInt(id).toString())
    ]);
    expect(actualHubId).toBe(hubId);
    expect(localId).not.toBe(hubId);
    const keyFile = process.env.DUBHE_POLKADOT_KEY_FILE;
    if (!localHub && !keyFile)
      throw new Error('Set DUBHE_POLKADOT_KEY_FILE to a funded Paseo test key');
    const wallet = keyFile ? new Wallet((await readFile(keyFile, 'utf8')).trim()) : undefined;
    let hubSigner: EvmSigner;
    if (wallet) {
      if (BigInt(await hubRpc<string>('eth_getBalance', [wallet.address, 'latest'])) === 0n) {
        throw new Error(`Paseo test wallet has no funds: ${wallet.address}`);
      }
      hubSigner = signForNetwork(wallet, hubRpc);
    } else {
      const [address] = await hubRpc<string[]>('eth_accounts');
      if (!address)
        throw new Error('Start the local Hub ETH-RPC adapter in dev mode or supply a key file');
      hubSigner = { address, sendTransaction: (tx) => hubRpc('eth_sendTransaction', [tx]) };
    }
    // The test can use the same owner on both networks even though their native assets differ.
    await localRpc('anvil_setBalance', [hubSigner.address, '0x56bc75e2d63100000']);
    await localRpc('anvil_impersonateAccount', [hubSigner.address]);
    const temp = await mkdtemp(path.join(tmpdir(), 'dubhe-polkadot-'));
    const dbPath = path.join(temp, 'index.sqlite');
    let index = new MultiChainIndex(dbPath);
    const server = createIndexServer({ getRecord: (query) => index.getRecord(query) });
    try {
      const project = path.join(temp, 'evm', dubheConfig.name);
      await cp(path.join(root, 'evm/counter64/src'), path.join(project, 'src'), {
        recursive: true
      });
      await codegenEvm(temp, dubheConfig);
      const solc = process.env.DUBHE_SOLC_BIN ? ['--use', process.env.DUBHE_SOLC_BIN] : [];
      await run(
        process.env.DUBHE_FORGE_BIN ?? 'forge',
        ['build', '--root', project, '--evm-version', 'paris', ...solc],
        { timeout: 120_000 }
      );
      const { bytecode } = JSON.parse(
        await readFile(path.join(project, 'out/Counter.sol/Counter.json'), 'utf8')
      );
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing index HTTP address');
      const indexUrl = `http://127.0.0.1:${address.port}/record`;
      const localClient = createClient({
        chainId: localId,
        rpc: localRpc,
        resources,
        indexUrl,
        signer: {
          address: hubSigner.address,
          sendTransaction: (tx) => localRpc('eth_sendTransaction', [tx])
        }
      });
      const hubClient = createClient({
        chainId: hubId,
        rpc: hubRpc,
        signer: hubSigner,
        resources,
        indexUrl
      });
      const deploy = async (
        client: typeof localClient,
        chainId: string
      ): Promise<EvmDeployment> => {
        const receipt = await client.deploy(bytecode.object);
        return {
          chain: 'evm',
          chainId,
          address: receipt.deployment.address,
          startHeight: receipt.block.toString(),
          transaction: receipt.transaction
        };
      };
      const deployments = await Promise.all([
        deploy(localClient, localId),
        deploy(hubClient, hubId)
      ]);
      const filename = path.join(temp, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        filename,
        createDeploymentManifest(dubheConfig.name, resources, deployments)
      );
      const manifest = await readDeploymentManifest(filename);
      const anvil = getDeployment(manifest, 'evm', localId);
      const polkadot = getDeployment(manifest, 'evm', hubId);
      const anvilContract = localClient.contract(anvil.address);
      const hubContract = hubClient.contract(polkadot.address);
      const sourceConfig = {
        ...polkadot,
        fromBlock: BigInt(polkadot.startHeight),
        resources,
        blocksPerPoll: 32n
      };
      const hubSource = createEvmSource({ ...sourceConfig, rpc: hubRpc });
      const localSource = createEvmSource({
        ...anvil,
        rpc: localRpc,
        fromBlock: BigInt(anvil.startHeight),
        resources,
        confirmations: 0n
      });
      await expect(
        createEvmSource({ ...sourceConfig, rpc: localRpc }).poll(hubSource.start)
      ).rejects.toThrow('chain ID does not match');
      const set = (contract: typeof hubContract, value: bigint) =>
        contract.write({ name: 'setValue', inputs: ['u64'], args: [value] });
      await set(anvilContract, 11n);
      expect((await index.sync(localSource)).indexed).toBe(1);
      expect(await hubContract.query('value', hubSigner.address)).toBeNull();
      const first = await set(hubContract, 7n);
      const catchUp = async (total: number) => {
        let count = 0;
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          count += (await index.sync(hubSource)).indexed;
          if (count >= total) return count;
          await sleep(500);
        }
        throw new Error(`Polkadot finalized index reached ${count}/${total} events`);
      };
      expect(await catchUp(1)).toBe(1);
      expect(await hubContract.query('value', hubSigner.address)).toMatchObject({
        transaction: first.transactionHash,
        value: { value: '7' }
      });

      const [second, third] = await (async () => {
        index.close();
        try {
          const next = await set(hubContract, 8n);
          return [next, await set(hubContract, 9007199254740993n)] as const;
        } finally {
          index = new MultiChainIndex(dbPath);
        }
      })();
      expect(await catchUp(2)).toBe(2);
      expect(await hubContract.readResource('value', hubSigner.address)).toEqual({
        value: '9007199254740993'
      });
      expect(await hubContract.query('value', hubSigner.address)).toMatchObject({
        transaction: third.transactionHash,
        value: { value: '9007199254740993' }
      });
      expect(await anvilContract.readResource('value', hubSigner.address)).toEqual({ value: '11' });
      expect((await anvilContract.query('value', hubSigner.address))?.value).toEqual({
        value: '11'
      });
      expect((await index.sync(hubSource)).indexed).toBe(0);
      expect((await index.sync(localSource)).indexed).toBe(0);
      const { DatabaseSync } = createRequire(process.execPath)(
        'node:sqlite'
      ) as typeof import('node:sqlite');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(
          db
            .prepare('SELECT transaction_id FROM events WHERE chain_id = ? ORDER BY rowid')
            .all(hubId)
        ).toEqual(
          [first, second, third].map((receipt) => ({ transaction_id: receipt.transactionHash }))
        );
        expect(db.prepare('SELECT chain_id FROM cursors ORDER BY chain_id').all()).toEqual(
          [localId, hubId].sort().map((chain_id) => ({ chain_id }))
        );
      } finally {
        db.close();
      }
      console.info(
        `Hub deployment ${polkadot.transaction}; finalized writes ${second.transactionHash}, ${third.transactionHash}`
      );
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      index.close();
      await rm(temp, { recursive: true, force: true });
      await localRpc('anvil_stopImpersonatingAccount', [hubSigner.address]);
    }
  },
  480_000
);
