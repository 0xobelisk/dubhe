import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { decodeSuiPrivateKey } from '@mysten/sui/cryptography';
import { SuiClient, type SuiTransactionBlockResponse } from '@mysten/sui/client';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { requestSuiFromFaucetV2 } from '@mysten/sui/faucet';
import { SuiGrpcClient } from '@mysten/sui-v2/grpc';
import { codegen, codegenEvm, codegenSolana } from '@0xobelisk/sui-common';
import { Connection, Keypair, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createClient as createSolanaClient } from '@0xobelisk/client/solana';
import { createClient as createObeliskClient, createObeliskRpc } from '@0xobelisk/client/obelisk';
import {
  assertDeploymentSchema,
  createDeploymentManifest,
  getDeployment,
  type EvmDeployment,
  type SolanaDeployment,
  type SuiDeployment
} from '@0xobelisk/client/deployment';
import {
  createClient as createEvmClient,
  createEvmRpc,
  type EvmTransaction
} from '@0xobelisk/client/evm';
import {
  createEvmSource,
  createIndexClient,
  createIndexServer,
  createObeliskSource,
  createSuiSource,
  createSolanaSource,
  readDeploymentManifest,
  writeDeploymentManifest,
  MultiChainIndex
} from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../counter.config';
import { sleep } from './setup';
import { dubheReceipts, prepareNear } from './near-counter';
import { prepareAptos } from './aptos-counter';
import { prepareStellar } from './stellar-counter';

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

async function prepareSui(rootDir: string, rpc: string, faucet: string, schema = resources) {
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

  async function call(
    target: `${string}::${string}::${string}`,
    objects: string[],
    value?: bigint
  ) {
    const transaction = new Transaction();
    transaction.moveCall({
      target,
      arguments: [
        ...objects.map((id) => transaction.object(id)),
        ...(value === undefined ? [] : [transaction.pure.u64(value)])
      ]
    });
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
  const published = await publish('counter');
  const packageId = publishedPackage(published);
  const genesis = await call(`${packageId}::genesis::run`, [hubId, '0x6']);
  const dappId = createdObject(genesis, '::dapp_service::DappStorage');
  const init = await call(`${packageId}::user_storage_init::init_user_storage`, [hubId, dappId]);
  const userStorage = createdObject(init, '::dapp_service::UserStorage');

  return {
    address,
    increment: () => call(`${packageId}::counter_system::inc`, [userStorage]),
    setCounter: (value: bigint) => call(`${packageId}::counter_system::set`, [userStorage], value),
    deployment: {
      chain: 'sui',
      chainId: info.chainId,
      address: packageId,
      frameworkPackageIds: [frameworkId],
      dappHubId: hubId,
      dappStorageId: dappId,
      startHeight: info.checkpointHeight.toString(),
      transaction: published.digest
    } satisfies SuiDeployment,
    source: (entry: SuiDeployment) =>
      createSuiSource({
        client: grpc,
        chainId: entry.chainId,
        packageId: entry.address,
        frameworkPackageIds: entry.frameworkPackageIds,
        fromCheckpoint: BigInt(entry.startHeight),
        checkpointsPerPoll: 64,
        resources: schema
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
    deployment: {
      chain: 'evm',
      chainId,
      address: result.deployment.address,
      startHeight: result.block.toString(),
      transaction: result.transaction
    } satisfies EvmDeployment,
    contract: (entry: EvmDeployment) => client.contract(entry.address),
    source: (entry: EvmDeployment) =>
      createEvmSource({
        rpc: evmRpc,
        chainId: entry.chainId,
        address: entry.address,
        fromBlock: BigInt(entry.startHeight),
        resources,
        confirmations: 0n,
        blocksPerPoll: 2n
      })
  };
}

async function prepareSolana(rootDir: string, rpc: string, indexUrl: string) {
  const project = path.join(rootDir, 'solana', dubheConfig.name);
  const artifactDir = path.join(project, 'target', 'deploy');
  const artifact = path.join(artifactDir, dubheConfig.name + '.so');
  const buildBinary = process.env.DUBHE_SOLANA_BUILD_BIN;
  const platformTools = process.env.DUBHE_SOLANA_PLATFORM_TOOLS;
  const buildOptions = { cwd: project, timeout: 480_000, maxBuffer: 8 * 1024 * 1024 };
  if (platformTools) {
    const rust = path.join(platformTools, 'rust', 'bin');
    const executable = (name: string) =>
      path.join(rust, name + (process.platform === 'win32' ? '.exe' : ''));
    const targetDir = path.join(project, 'target');
    await run(
      executable('cargo'),
      [
        'build',
        '--target',
        'sbf-solana-solana',
        '--release',
        '--locked',
        '--target-dir',
        targetDir
      ],
      { ...buildOptions, env: { ...process.env, RUSTC: executable('rustc') } }
    );
    await mkdir(artifactDir, { recursive: true });
    await cp(
      path.join(targetDir, 'sbf-solana-solana', 'release', dubheConfig.name + '.so'),
      artifact
    );
  } else
    await run(
      buildBinary ?? 'cargo',
      [
        ...(buildBinary ? [] : ['build-sbf']),
        '--manifest-path',
        path.join(project, 'Cargo.toml'),
        '--sbf-out-dir',
        artifactDir,
        ...(process.env.DUBHE_SOLANA_TOOLS_VERSION
          ? ['--tools-version', process.env.DUBHE_SOLANA_TOOLS_VERSION]
          : []),
        '--',
        '--locked'
      ],
      buildOptions
    );

  const connection = new Connection(rpc, 'confirmed');
  const fundedKeypair = process.env.DUBHE_SOLANA_FUNDED_KEYPAIR;
  const deployer = fundedKeypair
    ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(fundedKeypair, 'utf8'))))
    : Keypair.generate();
  const program = Keypair.generate();
  const authorityFile = path.join(rootDir, 'solana-deployer.json');
  const programFile = path.join(rootDir, 'solana-program.json');
  await Promise.all([
    writeFile(authorityFile, JSON.stringify([...deployer.secretKey]), { mode: 0o600 }),
    writeFile(programFile, JSON.stringify([...program.secretKey]), { mode: 0o600 })
  ]);
  if (fundedKeypair) {
    if ((await connection.getBalance(deployer.publicKey)) < 5 * LAMPORTS_PER_SOL) {
      throw new Error('The Solana fixture payer needs at least 5 local SOL');
    }
  } else {
    const latest = await connection.getLatestBlockhash('confirmed');
    const airdrop = await connection.requestAirdrop(deployer.publicKey, 5 * LAMPORTS_PER_SOL);
    const funds = await connection.confirmTransaction(
      { ...latest, signature: airdrop },
      'confirmed'
    );
    if (funds.value.err) throw new Error('Solana local faucet did not fund the deployer');
  }

  const { stdout } = await run(
    process.env.DUBHE_SOLANA_BIN ?? 'solana',
    [
      '--url',
      rpc,
      '--keypair',
      authorityFile,
      '--output',
      'json',
      'program',
      'deploy',
      '--program-id',
      programFile,
      artifact
    ],
    { timeout: 120_000 }
  );
  const receipt = JSON.parse(stdout) as { programId: string; signature?: string };
  const address = program.publicKey.toBase58();
  if (receipt.programId !== address)
    throw new Error('Solana deployment returned the wrong program ID');
  const [publication] = await connection.getSignaturesForAddress(
    program.publicKey,
    { limit: 1 },
    'confirmed'
  );
  const signature = receipt.signature ?? publication?.signature;
  if (!signature) throw new Error('Solana deployment did not return a transaction');
  const status = await connection.getSignatureStatus(signature, { searchTransactionHistory: true });
  if (!status.value || status.value.err)
    throw new Error('Solana deployment transaction was not accepted');

  const chainId = await connection.getGenesisHash();
  const client = createSolanaClient({
    chainId,
    connection,
    resources,
    indexUrl,
    signer: {
      publicKey: deployer.publicKey,
      sendTransaction: (transaction) => {
        transaction.sign(deployer);
        return connection.sendRawTransaction(transaction.serialize());
      }
    }
  });
  return {
    owner: deployer.publicKey.toBase58(),
    deployment: {
      chain: 'solana',
      chainId,
      address,
      startHeight: String(status.value.slot),
      transaction: signature
    } satisfies SolanaDeployment,
    program: (entry: SolanaDeployment) => client.program(entry.address),
    source: (entry: SolanaDeployment) =>
      createSolanaSource({
        connection,
        chainId: entry.chainId,
        programId: entry.address,
        fromSlot: BigInt(entry.startHeight),
        resources
      })
  };
}

const includeStellar = process.env.DUBHE_STELLAR_E2E === '1';
const includeAptos = includeStellar || process.env.DUBHE_APTOS_E2E === '1';
const includeNear = includeAptos || process.env.DUBHE_NEAR_E2E === '1';
const includeSolana = includeNear || process.env.DUBHE_SOLANA_E2E === '1';

it.runIf(process.env.DUBHE_MULTICHAIN_E2E === '1')(
  'deploys, writes, indexes and isolates one Counter schema on ' +
    [
      'Sui',
      'EVM',
      ...(includeSolana ? ['Solana'] : []),
      ...(includeNear ? ['NEAR'] : []),
      ...(includeAptos ? ['Aptos'] : []),
      ...(includeStellar ? ['Stellar'] : [])
    ].join(', '),
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), 'dubhe-multi-chain-'));
    const suiRpc = localEndpoint(process.env.DUBHE_SUI_RPC ?? 'http://127.0.0.1:9000');
    const faucet = localEndpoint(process.env.DUBHE_SUI_FAUCET ?? 'http://127.0.0.1:9123');
    const evmRpc = localEndpoint(process.env.DUBHE_EVM_RPC ?? 'http://127.0.0.1:8545');
    const solanaRpc = includeSolana
      ? localEndpoint(process.env.DUBHE_SOLANA_RPC ?? 'http://127.0.0.1:8899')
      : undefined;
    const database = path.join(temp, 'index.sqlite');
    let index = new MultiChainIndex(database);
    const server = createIndexServer({ getRecord: (query) => index.getRecord(query) });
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

      if (solanaRpc) {
        await cp(
          path.join(root, 'solana/counter/src/lib.rs'),
          path.join(temp, 'solana/counter/src/lib.rs')
        );
        await codegenSolana(temp, dubheConfig);
        await cp(
          path.join(root, 'solana/counter/Cargo.lock'),
          path.join(temp, 'solana/counter/Cargo.lock')
        );
      }
      const [suiResult, evmResult, solanaResult, aptosResult, stellarResult] =
        await Promise.allSettled([
          prepareSui(temp, suiRpc, faucet),
          prepareEvm(temp, evmRpc, indexUrl),
          solanaRpc ? prepareSolana(temp, solanaRpc, indexUrl) : Promise.resolve(undefined),
          includeAptos
            ? prepareAptos(
                root,
                temp,
                indexUrl,
                localEndpoint(process.env.DUBHE_APTOS_RPC ?? 'http://127.0.0.1:8080/v1'),
                localEndpoint(process.env.DUBHE_APTOS_FAUCET ?? 'http://127.0.0.1:8081')
              )
            : Promise.resolve(undefined),
          includeStellar ? prepareStellar(root, temp, indexUrl) : Promise.resolve(undefined)
        ]);
      if (suiResult.status === 'rejected') throw suiResult.reason;
      if (evmResult.status === 'rejected') throw evmResult.reason;
      if (solanaResult.status === 'rejected') throw solanaResult.reason;
      if (aptosResult.status === 'rejected') throw aptosResult.reason;
      if (stellarResult.status === 'rejected') throw stellarResult.reason;
      const sui = suiResult.value;
      const evm = evmResult.value;
      const solana = solanaResult.value;
      const aptos = aptosResult.value;
      const stellar = stellarResult.value;
      // Keep the first NEAR write close to deployment on the paced receipt feed.
      const near = includeNear ? await prepareNear(root, temp, indexUrl) : undefined;

      const manifestFile = path.join(temp, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        manifestFile,
        createDeploymentManifest(dubheConfig.name, resources, [
          sui.deployment,
          evm.deployment,
          ...(solana ? [solana.deployment] : []),
          ...(near ? [near.deployment] : []),
          ...(aptos ? [aptos.deployment] : []),
          ...(stellar ? [stellar.deployment] : [])
        ])
      );
      const manifest = await readDeploymentManifest(manifestFile);
      assertDeploymentSchema(manifest, dubheConfig.name, resources);
      const suiEntry = getDeployment(manifest, 'sui', sui.deployment.chainId);
      const evmEntry = getDeployment(manifest, 'evm', evm.deployment.chainId);
      const suiSource = sui.source(suiEntry);
      const evmSource = evm.source(evmEntry);
      const evmContract = evm.contract(evmEntry);
      const solanaEntry = solana && getDeployment(manifest, 'solana', solana.deployment.chainId);
      const solanaSource = solana && solanaEntry && solana.source(solanaEntry);
      const solanaProgram = solana && solanaEntry && solana.program(solanaEntry);
      const nearEntry = near && getDeployment(manifest, 'near', near.deployment.chainId);
      const nearContract = near && nearEntry && near.contract(nearEntry);
      const nearSource = near && nearEntry && near.source(nearEntry);
      const nearQuery = near && nearEntry && { ...nearEntry, resource: 'value', owner: near.owner };
      const aptosEntry = aptos && getDeployment(manifest, 'aptos', aptos.deployment.chainId);
      const aptosContract = aptos && aptosEntry && aptos.contract(aptosEntry);
      const aptosSource = aptos && aptosEntry && aptos.source(aptosEntry);
      const aptosQuery = aptos &&
        aptosEntry && { ...aptosEntry, resource: 'value', owner: aptos.owner };
      const stellarEntry =
        stellar && getDeployment(manifest, 'stellar', stellar.deployment.chainId);
      const stellarContract = stellar && stellarEntry && stellar.contract(stellarEntry);
      const stellarSource = stellar && stellarEntry && stellar.source(stellarEntry);
      const stellarQuery = stellar &&
        stellarEntry && { ...stellarEntry, resource: 'value', owner: stellar.owner };
      const suiQuery = { ...suiEntry, resource: 'value', owner: sui.address };
      const solanaQuery = solana &&
        solanaEntry && { ...solanaEntry, resource: 'value', owner: solana.owner };
      const [firstSui, secondEvm, firstSolana, nearWrites, firstAptos, firstStellar] =
        await Promise.all([
          sui.increment(),
          evmContract.write({ name: 'inc' }).then(() => evmContract.write({ name: 'inc' })),
          solanaProgram?.write('value', Uint8Array.of(0)),
          nearContract &&
            (async () => {
              const first = await nearContract.write({ method: 'inc' });
              const multiple = await nearContract.write({
                method: 'inc_twice',
                gas: 100_000_000_000_000n
              });
              return { first, multiple };
            })(),
          aptosContract?.write({ module: 'counter', method: 'inc' }),
          stellar && stellarEntry && stellar.inc(stellarEntry)
        ]);
      async function catchUp(
        expected: string,
        solanaValue = '1',
        aptosValue = '1',
        stellarValue = '1'
      ) {
        const deadline = Date.now() + (solanaSource ? 75_000 : 15_000);
        let observed: Record<string, string | boolean | undefined> = {};
        do {
          await Promise.all([
            observed.sui !== expected && index.sync(suiSource),
            observed.evm !== '2' && index.sync(evmSource),
            solanaSource && observed.solana !== solanaValue && index.sync(solanaSource),
            aptosSource && observed.aptos !== aptosValue && index.sync(aptosSource),
            stellarSource && observed.stellar !== stellarValue && index.sync(stellarSource)
          ]);
          const [suiRecord, evmRecord, solanaRecord, aptosRecord, stellarRecord] =
            await Promise.all([
              query.getRecord(suiQuery),
              evmContract.query('value', evm.address),
              solanaQuery ? query.getRecord(solanaQuery) : undefined,
              aptosQuery ? query.getRecord(aptosQuery) : undefined,
              stellarQuery ? query.getRecord(stellarQuery) : undefined
            ]);
          observed = {
            sui: suiRecord?.value.value,
            evm: evmRecord?.value.value,
            ...(solanaQuery && { solana: solanaRecord?.value.value }),
            ...(aptosQuery && { aptos: aptosRecord?.value.value }),
            ...(stellarQuery && { stellar: stellarRecord?.value.value })
          };
          if (
            observed.sui === expected &&
            observed.evm === '2' &&
            (!solanaQuery || observed.solana === solanaValue) &&
            (!aptosQuery || observed.aptos === aptosValue) &&
            (!stellarQuery || observed.stellar === stellarValue)
          ) {
            return;
          }
          await sleep(200);
        } while (Date.now() < deadline);
        throw new Error('The indexed Counter values did not catch up: ' + JSON.stringify(observed));
      }

      await catchUp('1');
      expect(await query.getRecord(suiQuery)).toMatchObject({
        value: { value: '1' },
        transaction: firstSui.digest
      });
      expect(await evmContract.query('value', evm.address)).toMatchObject({
        value: { value: '2' },
        transaction: secondEvm.transactionHash
      });
      expect(await evmContract.readResource('value', evm.address)).toEqual({ value: '2' });
      if (aptos && aptosContract && firstAptos) {
        expect(await aptosContract.query('value', aptos.owner)).toMatchObject({
          value: { value: '1' },
          transaction: firstAptos.transaction,
          height: firstAptos.version.toString()
        });
        expect(await aptosContract.readResource('value', aptos.owner)).toEqual({ value: '1' });
        expect(await aptosContract.readResource('value', '0xff')).toBeNull();
      }
      if (stellar && stellarContract && firstStellar) {
        expect(await stellarContract.query('value', stellar.owner)).toMatchObject({
          value: { value: '1' },
          transaction: firstStellar.transaction,
          height: firstStellar.ledger.toString()
        });
        expect(await stellarContract.readResource('value', stellar.owner)).toEqual({ value: '1' });
      }

      if (near && nearEntry && nearSource && nearContract && nearQuery && nearWrites) {
        const { first: firstNear, multiple } = nearWrites;
        const { DatabaseSync } = createRequire(process.execPath)(
          'node:sqlite'
        ) as typeof import('node:sqlite');
        async function waitForNearValue(source: typeof nearSource, value: string) {
          const deadline = Date.now() + 120_000;
          do {
            await index.sync(source);
            if (index.getRecord(nearQuery)?.value.value === value) return;
            await sleep(200);
          } while (Date.now() < deadline);
          throw new Error(`NEAR Counter did not reach ${value}`);
        }
        function eventRows(transaction: string) {
          const db = new DatabaseSync(database, { readOnly: true });
          try {
            return db
              .prepare(
                `
              SELECT event_id, event_index FROM events
              WHERE chain = 'near' AND chain_id = ? AND deployment = ? AND transaction_id = ?
              ORDER BY length(height), height, event_index, event_id
            `
              )
              .all(nearEntry.chainId, nearEntry.address, transaction);
          } finally {
            db.close();
          }
        }
        const [firstReceipt] = dubheReceipts(firstNear, nearEntry.address);
        expect(firstReceipt).toBeDefined();
        await waitForNearValue(
          near.source(nearEntry, 24, await near.receiptHeight(firstReceipt)),
          '1'
        );
        expect(await nearContract.query('value', near.owner)).toMatchObject({
          value: { value: '1' },
          transaction: firstNear.transaction.hash
        });
        expect(
          await query.getRecord({ ...nearQuery, chainId: nearEntry.chainId + '-other' })
        ).toBeNull();
        expect(await query.getRecord({ ...nearQuery, address: 'other.' + near.owner })).toBeNull();

        const receipts = dubheReceipts(multiple, nearEntry.address);
        expect(new Set(receipts.map(({ id }) => id)).size).toBe(2);
        const heights: number[] = await Promise.all(
          receipts.map((receipt) => near.receiptHeight(receipt))
        );
        const ordered = receipts
          .map((receipt, i) => ({ receipt, height: heights[i] }))
          .sort((a, b) => a.height - b.height);
        expect(ordered[0].height).toBeLessThan(ordered[1].height);
        await waitForNearValue(near.source(nearEntry, 12, ordered[0].height), '2');
        expect(eventRows(multiple.transaction.hash)).toEqual([
          { event_id: ordered[0].receipt.id, event_index: 0 }
        ]);

        index.close();
        index = new MultiChainIndex(database);
        await waitForNearValue(near.source(nearEntry, 12, ordered[1].height), '3');
        expect(index.getRecord(nearQuery)).toMatchObject({
          value: { value: '3' },
          transaction: multiple.transaction.hash,
          receipt: ordered[1].receipt.id
        });
        expect(await nearContract.readResource('value', near.owner)).toEqual({ value: '3' });
        const expectedRows = ordered.map(({ receipt }) => ({
          event_id: receipt.id,
          event_index: 0
        }));
        expect(eventRows(multiple.transaction.hash)).toEqual(expectedRows);

        // Replay the original finalized blocks to test receipt deduplication independently of the cursor.
        const db = new DatabaseSync(database);
        try {
          db.prepare(
            "UPDATE cursors SET next_height = ? WHERE chain = 'near' AND chain_id = ? AND deployment = ?"
          ).run(ordered[0].height.toString(), nearEntry.chainId, nearEntry.address);
        } finally {
          db.close();
        }
        index.close();
        index = new MultiChainIndex(database);
        const replay = {
          ...near.source(nearEntry, 12, ordered[1].height),
          start: BigInt(ordered[0].height)
        };
        do {
          const result = await index.sync(replay);
          expect(result.indexed).toBe(0);
          if (!result.progressed) break;
        } while (true);
        expect(eventRows(multiple.transaction.hash)).toEqual(expectedRows);
        expect(index.getRecord(nearQuery)?.value.value).toBe('3');
        expect((await query.getRecord(suiQuery))?.value.value).toBe('1');
        expect((await evmContract.query('value', evm.address))?.value.value).toBe('2');
        if (solanaQuery) expect((await query.getRecord(solanaQuery))?.value.value).toBe('1');
        if (aptosQuery) expect((await query.getRecord(aptosQuery))?.value.value).toBe('1');
        console.info(
          `NEAR transaction ${multiple.transaction.hash} indexed both receipts in blocks ${ordered
            .map(({ height }) => height)
            .join(', ')}`
        );
      }

      await sui.increment();
      const thirdSui = await sui.increment();
      await catchUp('3');
      expect(await query.getRecord(suiQuery)).toMatchObject({
        value: { value: '3' },
        transaction: thirdSui.digest
      });
      expect(await evmContract.query('value', evm.address)).toMatchObject({
        value: { value: '2' }
      });
      expect(
        await query.getRecord({
          ...evmEntry,
          chainId: (BigInt(evmEntry.chainId) + 1n).toString(),
          resource: 'value',
          owner: evm.address
        })
      ).toBeNull();
      expect(await query.getRecord({ ...suiQuery, address: '0xff' })).toBeNull();

      if (solana && solanaProgram && solanaQuery) {
        expect(await query.getRecord(solanaQuery)).toMatchObject({
          value: { value: '1' },
          transaction: firstSolana?.transaction
        });
        const secondSolana = await solanaProgram.write('value', Uint8Array.of(0));
        await catchUp('3', '2');
        expect(await solanaProgram.readResource('value', solana.owner)).toEqual({ value: '2' });
        expect(await query.getRecord(solanaQuery)).toMatchObject({
          value: { value: '2' },
          transaction: secondSolana.transaction
        });
        expect((await query.getRecord(suiQuery))?.value.value).toBe('3');
        expect((await evmContract.query('value', evm.address))?.value.value).toBe('2');
        expect(
          await query.getRecord({
            ...solanaQuery,
            chainId: Keypair.generate().publicKey.toBase58()
          })
        ).toBeNull();
        expect(
          await query.getRecord({
            ...solanaQuery,
            address: Keypair.generate().publicKey.toBase58()
          })
        ).toBeNull();
      }

      if (aptos && aptosEntry && aptosQuery && aptosContract) {
        await aptosContract.write({ module: 'counter', method: 'inc' });
        await aptosContract.write({ module: 'counter', method: 'inc' });
        const latest = await aptosContract.write({ module: 'counter', method: 'inc' });
        await catchUp('3', '2', '4');
        expect(await aptosContract.query('value', aptos.owner)).toMatchObject({
          value: { value: '4' },
          transaction: latest.transaction,
          height: latest.version.toString()
        });
        expect(await aptosContract.readResource('value', aptos.owner)).toEqual({ value: '4' });
        expect(
          await query.getRecord({
            ...aptosQuery,
            chainId: ((Number(aptosEntry.chainId) + 1) % 256).toString()
          })
        ).toBeNull();
        expect(await query.getRecord({ ...aptosQuery, address: '0xff' })).toBeNull();
        expect(await query.getRecord({ ...aptosQuery, owner: '0xff' })).toBeNull();
        console.info(
          `Aptos publication ${aptosEntry.transaction}; final write ${latest.transaction} at version ${latest.version}`
        );
      }

      if (stellar && stellarEntry && stellarQuery && stellarContract) {
        for (let step = 0; step < 3; step++) await stellar.inc(stellarEntry);
        const latest = await stellar.inc(stellarEntry);
        await catchUp('3', '2', '4', '5');
        expect(await stellarContract.query('value', stellar.owner)).toMatchObject({
          value: { value: '5' },
          transaction: latest.transaction,
          height: latest.ledger.toString()
        });
        expect(await stellarContract.readResource('value', stellar.owner)).toEqual({ value: '5' });
        expect(await query.getRecord({ ...stellarQuery, chainId: '00'.repeat(32) })).toBeNull();
        console.info(
          `Stellar publication ${stellarEntry.transaction}; final write ${latest.transaction} in ledger ${latest.ledger}`
        );
      }

      index.close();
      index = new MultiChainIndex(database);
      if (solanaSource && solanaQuery) {
        expect((await index.sync(solanaSource)).indexed).toBe(0);
        expect(index.getRecord(solanaQuery)?.value.value).toBe('2');
      }
      expect((await index.sync(suiSource)).indexed).toBe(0);
      expect((await index.sync(evmSource)).indexed).toBe(0);
      if (aptosSource && aptosQuery) {
        expect((await index.sync(aptosSource)).indexed).toBe(0);
        expect((await query.getRecord(aptosQuery))?.value.value).toBe('4');
      }
      if (stellarSource && stellarQuery) {
        expect((await index.sync(stellarSource)).indexed).toBe(0);
        expect((await query.getRecord(stellarQuery))?.value.value).toBe('5');
      }
      if (nearQuery) expect((await query.getRecord(nearQuery))?.value.value).toBe('3');
      expect(index.getRecord(suiQuery)?.value.value).toBe('3');
      expect(
        index.getRecord({ ...evmEntry, resource: 'value', owner: evm.address })?.value.value
      ).toBe('2');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      index.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
  includeSolana ? 660_000 : 240_000
);

it.runIf(process.env.DUBHE_OBELISK_E2E === '1')(
  'deploys the same Counter schema to Sui and Obelisk and resumes missed finalized writes',
  async () => {
    const poc = process.env.DUBHE_OBELISK_POC_DIR;
    if (!poc) throw new Error('Set DUBHE_OBELISK_POC_DIR to the checkout used to build Obelisk');
    const { dubheConfig: shared } = createRequire(process.execPath)(
      path.resolve(poc, 'dubhe/dubhe.config.ts')
    ) as { dubheConfig: Parameters<typeof codegen>[1] };
    const schema = shared.resources!;
    const suiRpc = localEndpoint(process.env.DUBHE_SUI_RPC ?? 'http://127.0.0.1:9000');
    const faucet = localEndpoint(process.env.DUBHE_SUI_FAUCET ?? 'http://127.0.0.1:9123');
    const rpc = createObeliskRpc(
      localEndpoint(process.env.DUBHE_OBELISK_RPC ?? 'http://127.0.0.1:47100')
    );
    const keypair = new Ed25519Keypair();
    const temp = await mkdtemp(path.join(tmpdir(), 'dubhe-obelisk-'));
    const database = path.join(temp, 'index.sqlite');
    let index = new MultiChainIndex(database);
    const server = createIndexServer({ getRecord: (query) => index.getRecord(query) });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing index HTTP address');
      const indexUrl = `http://127.0.0.1:${address.port}/record`;
      const obelisk = createObeliskClient({
        rpc,
        indexUrl,
        chainId: process.env.DUBHE_OBELISK_CHAIN_ID ?? 'dubhe-localnet-0',
        signer: {
          publicKey: keypair.getPublicKey().toRawBytes(),
          sign: (bytes) => keypair.sign(bytes)
        }
      });
      await cp(
        path.join(poc, 'dubhe/src/counter/sources/systems'),
        path.join(temp, 'src/counter/sources/systems'),
        { recursive: true }
      );
      await cp(path.join(root, '../framework/src/dubhe'), path.join(temp, 'src/dubhe'), {
        recursive: true
      });
      await codegen(temp, shared, 'localnet');
      const sui = await prepareSui(temp, suiRpc, faucet, schema);
      const deployed = await obelisk.deployCounter();
      const file = path.join(temp, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        file,
        createDeploymentManifest(shared.name, schema, [sui.deployment, deployed.deployment])
      );
      const manifest = await readDeploymentManifest(file);
      assertDeploymentSchema(manifest, shared.name, schema);
      const entry = getDeployment(manifest, 'obelisk', deployed.deployment.chainId);
      const source = createObeliskSource({
        ...entry,
        rpc,
        resources: schema,
        fromHeight: BigInt(entry.startHeight),
        blocksPerPoll: 1
      });
      const suiEntry = getDeployment(manifest, 'sui', sui.deployment.chainId);
      const suiSource = sui.source(suiEntry);
      const suiQuery = { ...suiEntry, resource: 'counter', owner: sui.address };
      const query = createIndexClient(indexUrl);
      await sui.setCounter(11n);
      const until = Date.now() + 45_000;
      while (index.getRecord(suiQuery)?.value.value !== '11') {
        await index.sync(suiSource);
        if (Date.now() >= until) throw new Error('Sui index did not reach the Counter write');
        await sleep(100);
      }
      expect((await index.sync(source)).indexed).toBe(1);
      expect((await obelisk.query(entry, deployed.owner))?.value.value).toBe('7');

      const [first, second] = await (async () => {
        index.close();
        try {
          const first = await obelisk.setCounter(8n);
          const second = await obelisk.setCounter(9007199254740993n);
          return [first, second] as const;
        } finally {
          index = new MultiChainIndex(database);
        }
      })();
      let indexed = 0;
      for (;;) {
        const page = await index.sync(source);
        indexed += page.indexed;
        if (!page.progressed) break;
      }
      expect(indexed).toBe(2);
      expect(await obelisk.query(entry, deployed.owner)).toMatchObject({
        value: { value: '9007199254740993' },
        transaction: second.transaction,
        height: second.height.toString()
      });
      expect((await obelisk.readCounter())?.value.value).toBe('9007199254740993');
      expect((await query.getRecord(suiQuery))?.value.value).toBe('11');
      const { DatabaseSync } = createRequire(process.execPath)(
        'node:sqlite'
      ) as typeof import('node:sqlite');
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        expect(
          db
            .prepare(
              "SELECT transaction_id FROM events WHERE chain = 'obelisk' AND height <> ? ORDER BY rowid"
            )
            .all(entry.startHeight)
        ).toEqual([{ transaction_id: first.transaction }, { transaction_id: second.transaction }]);
      } finally {
        db.close();
      }
      expect((await index.sync(source)).indexed).toBe(0);
      console.info(
        `Obelisk finalized ${first.transaction} and ${second.transaction}; Sui remained at 11`
      );
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      index.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
  360_000
);
