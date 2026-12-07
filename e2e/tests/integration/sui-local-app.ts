import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import { SuiClient, type SuiTransactionBlockResponse } from '@mysten/sui/client';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { Transaction } from '@mysten/sui/transactions';
import { SuiGrpcClient } from '@mysten/sui-v2/grpc';
import type { SuiDeployment } from '@0xobelisk/client/deployment';
import { expect } from 'vitest';
import { sleep } from './setup';

const run = promisify(execFile);

function publishedPackage(result: SuiTransactionBlockResponse): string {
  const item = result.objectChanges?.find((change) => change.type === 'published');
  if (item?.type !== 'published') throw new Error('Sui publication did not return a package');
  return item.packageId;
}

export function createdObject(result: SuiTransactionBlockResponse, type: string): string {
  const item = result.objectChanges?.find(
    (change) => change.type === 'created' && change.objectType.endsWith(type)
  );
  if (item?.type !== 'created') throw new Error(`Sui transaction did not create ${type}`);
  return item.objectId;
}

export function localEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('This integration fixture only runs against local nodes');
  }
  return url.href;
}

export async function publishSuiApp(rootDir: string, rpc: string, faucet: string, app: string) {
  const sui = new SuiClient({ url: rpc });
  async function newOwner() {
    const signer = new Ed25519Keypair();
    const address = signer.toSuiAddress();
    await requestSuiFromFaucetV2({ host: faucet, recipient: address });
    for (let i = 0; ; i++) {
      if (BigInt((await sui.getBalance({ owner: address })).totalBalance) > 0n) break;
      if (i === 50) throw new Error('Sui faucet did not fund the local signer');
      await sleep(200);
    }
    return signer;
  }
  const signer = await newOwner();
  const address = signer.toSuiAddress();

  const grpc = new SuiGrpcClient({ baseUrl: rpc, network: 'localnet' });
  const { response: info } = await grpc.ledgerService.getServiceInfo({});
  if (!info.chainId || info.checkpointHeight === undefined)
    throw new Error('Missing Sui chain information');
  const chainId = await sui.getChainIdentifier();
  const move = path.join(rootDir, 'src');
  for (const dir of [app, 'dubhe']) {
    const file = path.join(move, dir, 'Move.toml');
    let manifest = (await readFile(file, 'utf8'))
      .replace(/^published-at\s*=.*\r?\n/gm, '')
      .replace(/^dubhe\s*=\s*"[^"]*"/m, 'dubhe = "0x0"');
    if (dir === app) {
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

  async function call(
    target: `${string}::${string}::${string}`,
    objects: string[],
    owner = signer
  ) {
    const transaction = new Transaction();
    transaction.moveCall({ target, arguments: objects.map((id) => transaction.object(id)) });
    const result = await sui.signAndExecuteTransaction({
      signer: owner,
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
  const published = await publish(app);
  const packageId = publishedPackage(published);
  const genesis = await call(`${packageId}::genesis::run`, [hubId, '0x6']);
  const dappId = createdObject(genesis, '::dapp_service::DappStorage');
  return {
    address,
    sui,
    grpc,
    signer,
    newOwner,
    call,
    deployment: {
      chain: 'sui',
      chainId: info.chainId,
      address: packageId,
      frameworkPackageIds: [frameworkId],
      dappHubId: hubId,
      dappStorageId: dappId,
      startHeight: info.checkpointHeight.toString(),
      transaction: published.digest
    } satisfies SuiDeployment
  };
}
