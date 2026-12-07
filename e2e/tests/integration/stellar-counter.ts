import { execFile } from 'node:child_process';
import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Address, Keypair, Networks, rpc, xdr } from '@stellar/stellar-sdk';
import { createClient, stellarChainId, type RecordValue } from '@0xobelisk/client/stellar';
import type { StellarDeployment } from '@0xobelisk/client/deployment';
import { createStellarSource, type MultiChainIndex } from '@0xobelisk/client/indexer';
import { billingResource, codegenStellar, type DubheConfig } from '@0xobelisk/sui-common';
import { expect } from 'vitest';
import { dubheConfig } from '../../counter.config';
import { sleep } from './setup';

const run = promisify(execFile);

export async function retryStellarRead<T>(read: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (
        attempt >= 4 ||
        !(error instanceof Error) ||
        !/fetch failed|ECONNRESET|ETIMEDOUT|socket hang up/i.test(error.message)
      )
        throw error;
      await sleep(200 * 2 ** attempt);
    }
  }
}

export async function prepareStellar(
  root: string,
  temp: string,
  indexUrl?: string,
  appConfig: DubheConfig = dubheConfig,
  billing?: { source: string; treasury: string }
) {
  const config = process.env;
  const endpoint = new URL(config.DUBHE_STELLAR_RPC ?? 'http://127.0.0.1:8000/rpc');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
  const networkPassphrase =
    config.DUBHE_STELLAR_NETWORK ?? (local ? Networks.STANDALONE : Networks.TESTNET);
  if (
    networkPassphrase === Networks.PUBLIC ||
    (!local && (endpoint.protocol !== 'https:' || networkPassphrase !== Networks.TESTNET))
  ) {
    throw new Error('The Stellar fixture only deploys to local networks and Testnet');
  }
  const server = new rpc.Server(endpoint.href, {
    allowHttp: local,
    timeout: 25_000,
    headers: local ? { Connection: 'close' } : undefined
  });
  const network = await server.getNetwork();
  if (network.passphrase !== networkPassphrase) throw new Error('Wrong Stellar fixture network');
  const chainId = stellarChainId(networkPassphrase);
  const payer = Keypair.random();
  const owner = payer.publicKey();
  await server.requestAirdrop(owner, config.DUBHE_STELLAR_FRIENDBOT);

  const project = path.join(temp, 'stellar', appConfig.name);
  await cp(
    billing?.source ?? path.join(root, 'stellar', appConfig.name, 'src/lib.rs'),
    path.join(project, 'src/lib.rs')
  );
  await codegenStellar(temp, appConfig);
  const lock = await readFile(path.join(root, 'stellar/counter/Cargo.lock'), 'utf8');
  await writeFile(
    path.join(project, 'Cargo.lock'),
    lock.replace('name = "counter"', 'name = "' + appConfig.name + '"')
  );
  const target = path.join(project, 'target');
  await run(
    config.DUBHE_STELLAR_CARGO_BIN ?? 'cargo',
    ['build', '--locked', '--release', '--target', 'wasm32v1-none', '--target-dir', target],
    { cwd: project, timeout: 300_000 }
  );
  const wasm = await readFile(
    path.join(target, 'wasm32v1-none', 'release', appConfig.name + '.wasm')
  );
  const resources = billing
    ? { ...appConfig.resources, dubhe_billing: billingResource }
    : appConfig.resources ?? {};
  const { structs } = appConfig;
  const clientFor = (payer: Keypair) =>
    createClient({
      server,
      networkPassphrase,
      resources,
      structs,
      indexUrl,
      signer: {
        publicKey: payer.publicKey(),
        signTransaction(transaction) {
          transaction.sign(payer);
          return transaction;
        }
      }
    });
  const client = clientFor(payer);
  const nativeAsset = billing ? await client.ensureNativeAsset() : undefined;
  if (billing) await server.requestAirdrop(billing.treasury, config.DUBHE_STELLAR_FRIENDBOT);
  const publication = await client.deploy(
    wasm,
    billing
      ? [
          Address.fromString(owner).toScVal(),
          Address.fromString(billing.treasury).toScVal(),
          Address.fromString(nativeAsset!).toScVal(),
          xdr.ScVal.scvU64(xdr.Uint64.fromString('10')),
          xdr.ScVal.scvU64(xdr.Uint64.fromString('2'))
        ]
      : undefined
  );
  return {
    server,
    owner,
    deployment: {
      chain: 'stellar',
      chainId,
      address: publication.address,
      startHeight: publication.ledger.toString(),
      transaction: publication.transaction
    } satisfies StellarDeployment,
    contract: (entry: StellarDeployment) => client.contract(entry.address),
    async fundedSigner(entry: StellarDeployment) {
      const signer = Keypair.random();
      await server.requestAirdrop(signer.publicKey(), config.DUBHE_STELLAR_FRIENDBOT);
      return { owner: signer.publicKey(), contract: clientFor(signer).contract(entry.address) };
    },
    source(entry: StellarDeployment) {
      const source = createStellarSource({
        server,
        chainId: entry.chainId,
        address: entry.address,
        fromLedger: BigInt(entry.startHeight),
        resources,
        structs
      });
      return { ...source, poll: (cursor: bigint) => retryStellarRead(() => source.poll(cursor)) };
    },
    inc: (entry: StellarDeployment) =>
      client.contract(entry.address).write('inc', [Address.fromString(owner).toScVal()])
  };
}

export async function verifyStellarArchive(
  fixture: Awaited<ReturnType<typeof prepareStellar>>,
  index: MultiChainIndex,
  {
    resource,
    key,
    value,
    global = false
  }: { resource: string; key?: readonly (string | boolean)[]; value: RecordValue; global?: boolean }
) {
  const { server, deployment } = fixture;
  const owner = global ? undefined : fixture.owner;
  const contract = fixture.contract(deployment);
  const source = fixture.source(deployment);
  const query = { ...deployment, resource, owner, key };
  const live = await retryStellarRead(() => contract.inspectResource(resource, owner, key));
  if (!live) throw new Error('The Stellar test record was already archived');
  expect(live.value).toEqual(value);
  const { sequence } = await retryStellarRead(() => server.getLatestLedger());
  const remaining = live.liveUntilLedger - sequence;
  if (remaining > 150 || remaining < 1) {
    throw new Error(
      `Stellar archive fixture needs a local network with short persistent TTL (remaining ${remaining})`
    );
  }
  // Extend the instance and its WASM, leaving the record's independent persistent TTL alone.
  await contract.write('keep_alive', [xdr.ScVal.scvU32(remaining + 96)]);
  const deadline = Date.now() + 270_000;
  for (;;) {
    if (
      (await retryStellarRead(() => server.getLatestLedger())).sequence > live.liveUntilLedger &&
      (await retryStellarRead(() => contract.inspectResource(resource, owner, key))) === null
    )
      break;
    if (Date.now() >= deadline) throw new Error('The Stellar persistent entry did not archive');
    await sleep(700);
  }
  expect(index.getRecord(query)?.value).toEqual(value);
  expect(await retryStellarRead(() => contract.readResource(resource, owner, key))).toBeNull();
  const restored = await contract.restoreResource(resource, owner, key);
  expect(restored.ledger).toBeGreaterThan(BigInt(live.liveUntilLedger));
  const after = await retryStellarRead(() => contract.inspectResource(resource, owner, key));
  expect(after?.value).toEqual(value);
  expect(after?.liveUntilLedger).toBeGreaterThan(live.liveUntilLedger);
  const progress = Date.now() + 30_000;
  let count = 0;
  do {
    const page = await index.sync(source);
    count += page.indexed;
    if (!page.progressed) break;
    if (Date.now() >= progress)
      throw new Error('The Stellar index did not catch up after restoration');
  } while (true);
  expect(count).toBe(0);
  expect(index.getRecord(query)?.value).toEqual(after?.value);
  return {
    archivedAfter: live.liveUntilLedger,
    restoredAt: restored.ledger,
    transaction: restored.transaction
  };
}
