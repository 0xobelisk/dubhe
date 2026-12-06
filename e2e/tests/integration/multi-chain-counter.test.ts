import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import { SuiClient, type SuiTransactionBlockResponse } from '@mysten/sui/client';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui-v2/grpc';
import { codegen, codegenEvm } from '@0xobelisk/sui-common';
import {
  createClient as createEvmClient,
  createEvmRpc,
  type EvmTransaction
} from '@0xobelisk/client/evm';
import {
  createEvmSource,
  createIndexClient,
  createIndexServer,
  createSuiSource,
  MultiChainIndex
} from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../counter.config';
import { sleep } from './setup';

const run = promisify(execFile);
const root = path.resolve(__dirname, '../..');
const resources = dubheConfig.resources!;

function publishedPackage(result: SuiTransactionBlockResponse): string {
  const item = result.objectChanges?.find((change) => change.type === 'published');
  if (item?.type !== 'published') throw new Error('Sui publication did not return a package');
  return item.packageId;
}

function createdObject(result: SuiTransactionBlockResponse, type: string): string {
  const item = result.objectChanges?.find(
    (change) => change.type === 'created' && change.objectType.endsWith(type)
  );
  if (item?.type !== 'created') throw new Error(`Sui transaction did not create ${type}`);
  return item.objectId;
}

function localEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('This integration fixture only runs against local nodes');
  }
  return url.href;
}

async function prepareSui(rootDir: string, rpc: string, faucet: string) {
  const sui = new SuiClient({ url: rpc });
  const signer = new Ed25519Keypair();
  const address = signer.toSuiAddress();
  await requestSuiFromFaucetV2({ host: faucet, recipient: address });
  for (let i = 0; ; i++) {
    if (BigInt((await sui.getBalance({ owner: address })).totalBalance) > 0n) break;
    if (i === 50) throw new Error('Sui faucet did not fund the Counter deployer');
    await sleep(200);
  }

  const grpc = new SuiGrpcClient({ baseUrl: rpc, network: 'localnet' });
  const { response: info } = await grpc.ledgerService.getServiceInfo({});
  if (!info.chainId || info.checkpointHeight === undefined)
    throw new Error('Missing Sui chain information');
  const chainId = await sui.getChainIdentifier();
  const move = path.join(rootDir, 'src');
  for (const dir of ['counter', 'dubhe']) {
    const file = path.join(move, dir, 'Move.toml');
    let manifest = (await readFile(file, 'utf8'))
      .replace(/^published-at\s*=.*\r?\n/gm, '')
      .replace(/^dubhe\s*=\s*"[^"]*"/m, 'dubhe = "0x0"');
    if (dir === 'counter') {
      manifest = manifest.replace(/^Dubhe\s*=.*$/m, 'Dubhe = { local = "../dubhe" }');
    }
    if (process.env.DUBHE_SUI_FRAMEWORK_DIR) {
      const framework = path.resolve(process.env.DUBHE_SUI_FRAMEWORK_DIR).replace(/\\/g, '/');
      manifest = manifest.replace(/^Sui\s*=.*$/m, `Sui = { local = "${framework}" }`);
    }
    manifest = /^\[environments\]/m.test(manifest)
      ? manifest.replace(/^localnet\s*=\s*"[^"]*"/m, `localnet = "${chainId}"`)
      : manifest + `\n[environments]\nlocalnet = "${chainId}"\n`;
    await writeFile(file, manifest);
    await rm(path.join(move, dir, 'Published.toml'), { force: true });
    await rm(path.join(move, dir, 'Move.lock'), { force: true });
  }

  const secret = decodeSuiPrivateKey(signer.getSecretKey()).secretKey;
  const keystore = path.join(rootDir, 'sui.keystore');
  const clientConfig = path.join(rootDir, 'client.yaml');
  const pubfile = path.join(rootDir, 'Pub.localnet.toml');
  await writeFile(
    keystore,
    JSON.stringify([Buffer.concat([Buffer.from([0]), secret]).toString('base64')]),
    { mode: 0o600 }
  );
  await writeFile(
    clientConfig,
    [
      'keystore:',
      '  File: ' + JSON.stringify(keystore),
      'envs:',
      '  - alias: localnet',
      '    rpc: ' + rpc,
      '    ws: null',
      '    basic_auth: null',
      'active_env: localnet',
      'active_address: ' + JSON.stringify(address),
      ''
    ].join('\n')
  );
  await writeFile(pubfile, `build-env = "testnet"\nchain-id = "${chainId}"\n`);

  async function publish(project: string): Promise<SuiTransactionBlockResponse> {
    const { stdout } = await run(
      process.env.DUBHE_SUI_BIN ?? 'sui',
      [
        'client',
        '--client.config',
        clientConfig,
        'test-publish',
        path.join(move, project),
        '--build-env',
        'testnet',
        '--pubfile-path',
        pubfile,
        '--gas-budget',
        '1000000000',
        '--json'
      ],
      { timeout: 180_000, maxBuffer: 8 * 1024 * 1024 }
    );
    const result = JSON.parse(stdout) as SuiTransactionBlockResponse;
    expect(result.effects?.status.status, JSON.stringify(result.effects?.status)).toBe('success');
    await sui.waitForTransaction({ digest: result.digest });
    return result;
  }

  async function call(target: `${string}::${string}::${string}`, objects: string[]) {
    const transaction = new Transaction();
    transaction.moveCall({ target, arguments: objects.map((id) => transaction.object(id)) });
    const result = await sui.signAndExecuteTransaction({
      signer,
      transaction,
      options: { showEffects: true, showObjectChanges: true }
    });
    expect(result.effects?.status.status, JSON.stringify(result.effects?.status)).toBe('success');
    await sui.waitForTransaction({ digest: result.digest });
    return result;
  }

  const framework = await publish('dubhe');
  const frameworkId = publishedPackage(framework);
  const hubId = createdObject(framework, '::dapp_service::DappHub');
  await call(`${frameworkId}::genesis::run`, [hubId]);
  const packageId = publishedPackage(await publish('counter'));
  const genesis = await call(`${packageId}::genesis::run`, [hubId, '0x6']);
  const dappId = createdObject(genesis, '::dapp_service::DappStorage');
  const init = await call(`${packageId}::user_storage_init::init_user_storage`, [hubId, dappId]);
  const userStorage = createdObject(init, '::dapp_service::UserStorage');

  return {
    address,
    increment: () => call(`${packageId}::counter_system::inc`, [userStorage]),
    source: createSuiSource({
      client: grpc,
      chainId: info.chainId,
      packageId,
      frameworkPackageIds: [frameworkId],
      fromCheckpoint: info.checkpointHeight,
      resources
    })
  };
}

async function prepareEvm(rootDir: string, rpcUrl: string, indexUrl: string) {
  const project = path.join(rootDir, 'evm', dubheConfig.name);
  const binary = process.env.DUBHE_FORGE_BIN ?? 'forge';
  const solc = process.env.DUBHE_SOLC_BIN ? ['--use', process.env.DUBHE_SOLC_BIN] : [];
  await run(binary, ['build', '--root', project, ...solc], { timeout: 120_000 });
  const artifact = JSON.parse(
    await readFile(path.join(project, 'out/Counter.sol/Counter.json'), 'utf8')
  );
  const evmRpc = createEvmRpc(rpcUrl);
  const [address] = await evmRpc<string[]>('eth_accounts');
  const chainId = BigInt(await evmRpc<string>('eth_chainId')).toString();
  const client = createEvmClient({
    chainId,
    rpc: evmRpc,
    resources,
    indexUrl,
    // Anvil supplies unlocked, local-only accounts; production callers inject their wallet.
    signer: {
      address,
      sendTransaction: (tx: EvmTransaction) => evmRpc<string>('eth_sendTransaction', [tx])
    }
  });
  const result = await client.deploy(artifact.bytecode.object);
  return {
    address,
    contract: client.contract(result.deployment.address),
    source: createEvmSource({
      rpc: evmRpc,
      chainId,
      address: result.deployment.address,
      fromBlock: result.block,
      resources,
      confirmations: 0n,
      blocksPerPoll: 2n
    })
  };
}

it.runIf(process.env.DUBHE_MULTICHAIN_E2E === '1')(
  'deploys, writes, indexes and isolates one Counter schema on Sui and EVM',
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), 'dubhe-multi-chain-'));
    const suiRpc = localEndpoint(process.env.DUBHE_SUI_RPC ?? 'http://127.0.0.1:9000');
    const faucet = localEndpoint(process.env.DUBHE_SUI_FAUCET ?? 'http://127.0.0.1:9123');
    const evmRpc = localEndpoint(process.env.DUBHE_EVM_RPC ?? 'http://127.0.0.1:8545');
    const database = path.join(temp, 'index.sqlite');
    let index = new MultiChainIndex(database);
    const server = createIndexServer(index);
    try {
      await new Promise<void>((resolve, reject) =>
        server.once('error', reject).listen(0, '127.0.0.1', resolve)
      );
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Index did not bind');
      const indexUrl = `http://127.0.0.1:${address.port}/record`;
      const query = createIndexClient(indexUrl);
      await cp(
        path.join(root, 'src/counter/sources/systems'),
        path.join(temp, 'src/counter/sources/systems'),
        { recursive: true }
      );
      await cp(path.join(root, '../framework/src/dubhe'), path.join(temp, 'src/dubhe'), {
        recursive: true
      });
      await cp(
        path.join(root, 'evm/counter/src/Counter.sol'),
        path.join(temp, 'evm/counter/src/Counter.sol'),
        { recursive: true }
      );
      await codegen(temp, dubheConfig, 'localnet');
      await codegenEvm(temp, dubheConfig);

      const [suiResult, evmResult] = await Promise.allSettled([
        prepareSui(temp, suiRpc, faucet),
        prepareEvm(temp, evmRpc, indexUrl)
      ]);
      if (suiResult.status === 'rejected') throw suiResult.reason;
      if (evmResult.status === 'rejected') throw evmResult.reason;
      const sui = suiResult.value;
      const evm = evmResult.value;
      const suiQuery = { ...sui.source.deployment, resource: 'value', owner: sui.address };
      const firstSui = await sui.increment();
      await evm.contract.write({ name: 'inc' });
      const secondEvm = await evm.contract.write({ name: 'inc' });

      async function catchUp(expected: string) {
        for (let attempt = 0; attempt < 60; attempt++) {
          await Promise.all([index.sync(sui.source), index.sync(evm.source)]);
          if (
            (await query.getRecord(suiQuery))?.value.value === expected &&
            (await evm.contract.query('value', evm.address))?.value.value === '2'
          )
            return;
          await sleep(200);
        }
        throw new Error('The indexed Counter values did not catch up');
      }

      await catchUp('1');
      expect(await query.getRecord(suiQuery)).toMatchObject({
        value: { value: '1' },
        transaction: firstSui.digest
      });
      expect(await evm.contract.query('value', evm.address)).toMatchObject({
        value: { value: '2' },
        transaction: secondEvm.transactionHash
      });
      expect(await evm.contract.readResource('value', evm.address)).toEqual({ value: '2' });

      await sui.increment();
      const thirdSui = await sui.increment();
      await catchUp('3');
      expect(await query.getRecord(suiQuery)).toMatchObject({
        value: { value: '3' },
        transaction: thirdSui.digest
      });
      expect(await evm.contract.query('value', evm.address)).toMatchObject({
        value: { value: '2' }
      });
      expect(
        await query.getRecord({
          ...evm.source.deployment,
          chainId: (BigInt(evm.source.deployment.chainId) + 1n).toString(),
          resource: 'value',
          owner: evm.address
        })
      ).toBeNull();
      expect(await query.getRecord({ ...suiQuery, address: '0xff' })).toBeNull();

      index.close();
      index = new MultiChainIndex(database);
      expect((await index.sync(sui.source)).indexed).toBe(0);
      expect((await index.sync(evm.source)).indexed).toBe(0);
      expect(index.getRecord(suiQuery)?.value.value).toBe('3');
      expect(
        index.getRecord({ ...evm.source.deployment, resource: 'value', owner: evm.address })?.value
          .value
      ).toBe('2');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      index.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
  240_000
);
