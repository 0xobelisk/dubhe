import { execFile } from 'node:child_process';
import { cp, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { Address, Keypair, Networks, rpc, xdr } from '@stellar/stellar-sdk';
import { createClient, stellarChainId } from '@0xobelisk/client/stellar';
import type { StellarDeployment } from '@0xobelisk/client/deployment';
import { createStellarSource, type MultiChainIndex } from '@0xobelisk/client/indexer';
import { codegenStellar } from '@0xobelisk/sui-common';
import { expect } from 'vitest';
import { dubheConfig } from '../../counter.config';
import { sleep } from './setup';

const run = promisify(execFile);

export async function prepareStellar(root: string, temp: string, indexUrl?: string) {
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
  const server = new rpc.Server(endpoint.href, { allowHttp: local, timeout: 25_000 });
  const network = await server.getNetwork();
  if (network.passphrase !== networkPassphrase) throw new Error('Wrong Stellar fixture network');
  const chainId = stellarChainId(networkPassphrase);
  const payer = Keypair.random();
  const owner = payer.publicKey();
  await server.requestAirdrop(owner, config.DUBHE_STELLAR_FRIENDBOT);

  const project = path.join(temp, 'stellar', dubheConfig.name);
  await cp(path.join(root, 'stellar/counter/src/lib.rs'), path.join(project, 'src/lib.rs'));
  await codegenStellar(temp, dubheConfig);
  await cp(path.join(root, 'stellar/counter/Cargo.lock'), path.join(project, 'Cargo.lock'));
  const target = path.join(project, 'target');
  await run(
    config.DUBHE_STELLAR_CARGO_BIN ?? 'cargo',
    ['build', '--locked', '--release', '--target', 'wasm32v1-none', '--target-dir', target],
    { cwd: project, timeout: 300_000 }
  );
  const wasm = await readFile(
    path.join(target, 'wasm32v1-none', 'release', dubheConfig.name + '.wasm')
  );
  const resources = dubheConfig.resources!;
  const client = createClient({
    server,
    networkPassphrase,
    resources,
    indexUrl,
    signer: {
      publicKey: owner,
      signTransaction(transaction) {
        transaction.sign(payer);
        return transaction;
      }
    }
  });
  const publication = await client.deploy(wasm);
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
    source: (entry: StellarDeployment) =>
      createStellarSource({
        server,
        chainId: entry.chainId,
        address: entry.address,
        fromLedger: BigInt(entry.startHeight),
        resources
      }),
    inc: (entry: StellarDeployment) =>
      client.contract(entry.address).write('inc', [Address.fromString(owner).toScVal()])
  };
}

export async function verifyStellarArchive(
  fixture: Awaited<ReturnType<typeof prepareStellar>>,
  index: MultiChainIndex,
  value: string
) {
  const { owner, server, deployment } = fixture;
  const contract = fixture.contract(deployment);
  const source = fixture.source(deployment);
  const query = { ...deployment, resource: 'value', owner };
  const live = await contract.inspectResource('value', owner);
  if (!live) throw new Error('The Stellar test record was already archived');
  expect(live.value).toEqual({ value });
  const { sequence } = await server.getLatestLedger();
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
      (await server.getLatestLedger()).sequence > live.liveUntilLedger &&
      (await contract.inspectResource('value', owner)) === null
    )
      break;
    if (Date.now() >= deadline) throw new Error('The Stellar persistent entry did not archive');
    await sleep(700);
  }
  expect(index.getRecord(query)?.value).toEqual({ value });
  expect(await contract.readResource('value', owner)).toBeNull();
  const restored = await contract.restoreResource('value', owner);
  expect(restored.ledger).toBeGreaterThan(BigInt(live.liveUntilLedger));
  const after = await contract.inspectResource('value', owner);
  expect(after?.value).toEqual({ value });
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
