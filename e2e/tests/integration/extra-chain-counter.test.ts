import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';
import { GasPrice } from '@cosmjs/stargate';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm-stargate';
import { Cell, beginCell, toNano, type Address, type StateInit, type Transaction } from '@ton/core';
import { Blockchain, internal } from '@ton/sandbox';
import { runTolkCompiler } from '@ton/tolk-js';
import { Account, RpcProvider } from 'starknet';
import { createClient as cosmosClient, createCosmWasmRpc } from '@0xobelisk/client/cosmwasm';
import {
  createDeploymentManifest,
  type CosmWasmDeployment,
  type StarknetDeployment,
  type TonDeployment
} from '@0xobelisk/client/deployment';
import {
  MultiChainIndex,
  createCosmWasmSource,
  createIndexServer,
  createStarknetSource,
  createTonSource,
  readDeploymentManifest,
  writeDeploymentManifest,
  type EventSource
} from '@0xobelisk/client/indexer';
import {
  createClient as starknetClient,
  createStarknetRpc,
  starknetChainId
} from '@0xobelisk/client/starknet';
import { createClient as tonClient } from '@0xobelisk/client/ton';
import { codegenTon } from '@0xobelisk/sui-common';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../counter64.config';
import { sleep } from './setup';

const resources = dubheConfig.resources!;

function localEndpoint(variable: string) {
  const url = new URL(process.env[variable] ?? '');
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error(`Set ${variable} to a local test endpoint`);
  }
  return url.href;
}

function inputFile(variable: string) {
  const file = process.env[variable];
  if (!file) throw new Error(`Set ${variable} to the fixture artifact`);
  return readFile(file);
}

interface Fixture {
  deployment: CosmWasmDeployment | StarknetDeployment | TonDeployment;
  source: EventSource;
  write(value: bigint): Promise<unknown>;
  read(): Promise<{ value: string } | null>;
  query(): Promise<{ value: Record<string, unknown> } | null>;
  failedWrite?(): Promise<void>;
}

async function prepareCosmWasm(_temp: string, indexUrl: string): Promise<Fixture> {
  const endpoint = localEndpoint('DUBHE_COSMWASM_RPC');
  const mnemonic = (await inputFile('DUBHE_COSMWASM_MNEMONIC_FILE')).toString().trim();
  const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, { prefix: 'wasm' });
  const [account] = await wallet.getAccounts();
  const signing = await SigningCosmWasmClient.connectWithSigner(endpoint, wallet, {
    gasPrice: GasPrice.fromString(process.env.DUBHE_COSMWASM_GAS_PRICE ?? '0.025ustake')
  });
  const chainId = await signing.getChainId();
  const client = cosmosClient({
    chainId,
    resources,
    indexUrl,
    reader: signing,
    signer: { address: account.address, client: signing }
  });
  const deployment = await client.deploy(await inputFile('DUBHE_COSMWASM_WASM'), 'dubhe-counter');
  const contract = client.contract(deployment.address);
  const source = createCosmWasmSource({
    ...deployment,
    rpc: createCosmWasmRpc(endpoint),
    fromHeight: BigInt(deployment.startHeight),
    resources
  });
  return {
    deployment,
    source,
    write: contract.write,
    read: () => contract.read(account.address),
    query: () => contract.query(account.address)
  };
}

async function prepareStarknet(_temp: string, indexUrl: string): Promise<Fixture> {
  const endpoint = localEndpoint('DUBHE_STARKNET_RPC');
  const rpc = createStarknetRpc(endpoint);
  const chainId = starknetChainId(await rpc<string>('starknet_chainId'));
  const [predeployed] = await rpc<{ address: string; private_key: string }[]>(
    'devnet_getPredeployedAccounts',
    {}
  );
  const provider = new RpcProvider({ nodeUrl: endpoint });
  const account = new Account({
    provider,
    address: predeployed.address,
    signer: predeployed.private_key
  });
  const contractClass = (await inputFile('DUBHE_STARKNET_SIERRA')).toString();
  const casm = JSON.parse((await inputFile('DUBHE_STARKNET_CASM')).toString());
  const client = starknetClient({
    chainId,
    rpc,
    resources,
    indexUrl,
    signer: {
      async deploy() {
        const result = await account.declareAndDeploy({ contract: contractClass, casm });
        return {
          address: result.deploy.contract_address,
          transaction: result.deploy.transaction_hash
        };
      },
      async invoke(address, entrypoint, calldata) {
        return (await account.execute({ contractAddress: address, entrypoint, calldata }))
          .transaction_hash;
      }
    }
  });
  const deployment = await client.deploy();
  const counter = client.contract(deployment.address);
  const source = createStarknetSource({
    ...deployment,
    rpc,
    fromBlock: BigInt(deployment.startHeight),
    resources,
    finality: 'l2'
  });
  return {
    deployment,
    source,
    write: counter.write,
    read: () => counter.read(predeployed.address),
    query: () => counter.query(predeployed.address)
  };
}

async function prepareTon(temp: string, indexUrl: string): Promise<Fixture> {
  await codegenTon(temp, dubheConfig);
  const filename = path.join(temp, 'ton', dubheConfig.name, 'counter.tolk');
  const source = await readFile(filename, 'utf8');
  const compiled = await runTolkCompiler({
    entrypointFileName: 'counter.tolk',
    fsReadCallback: () => source
  });
  if (compiled.status === 'error') throw new Error(compiled.message);
  const code = Cell.fromBase64(compiled.codeBoc64);
  const chain = await Blockchain.create();
  const owner = (await chain.treasury('counter-owner')).address;
  const chainId = createHash('sha256').update(randomBytes(32)).digest('hex');
  const transactions: Transaction[] = [];
  let destination: Address;
  const send = async (message: { to: Address; body: Cell; init?: StateInit }) => {
    const result = await chain.sendMessage(
      internal({
        from: owner,
        to: message.to,
        body: message.body,
        stateInit: message.init,
        value: toNano('0.05'),
        bounce: true
      })
    );
    const transaction = result.transactions.find(
      (tx) =>
        tx.inMessage?.info.type === 'internal' &&
        tx.inMessage.info.dest.equals(message.to) &&
        tx.inMessage.info.src.equals(owner)
    );
    if (!transaction || transaction.description.type !== 'generic')
      throw new Error('Missing TON destination transaction');
    transactions.push(transaction);
    return transaction;
  };
  const client = tonClient({
    indexUrl,
    chainId,
    resources,
    reader: {
      async chainId() {
        return chainId;
      },
      async getValue(address, owner) {
        return (
          await chain.runGetMethod(address, 'get_value', [
            { type: 'slice', cell: beginCell().storeAddress(owner).endCell() }
          ])
        ).stackReader;
      }
    },
    signer: {
      async sendAndConfirm(message) {
        destination = message.to;
        const tx = await send(message);
        if (tx.description.type !== 'generic' || tx.description.aborted)
          throw new Error('TON transaction was aborted');
        return { address: message.to, lt: tx.lt, transaction: tx.hash().toString('hex') };
      }
    }
  });
  const deployment = await client.deploy(code);
  const counter = client.contract(deployment.address);
  const eventSource = createTonSource({
    ...deployment,
    fromLt: BigInt(deployment.startHeight),
    resources,
    transactionsPerPoll: 1,
    history: {
      async finalizedHead() {
        return { chainId, seqno: 1 };
      },
      async transactions(address, start, limit) {
        return transactions
          .filter(({ lt }) => lt >= start)
          .slice(0, limit)
          .map((tx) => {
            const desc = tx.description;
            if (desc.type !== 'generic') throw new Error('Invalid sandbox transaction');
            return {
              account: address,
              hash: tx.hash().toString('hex'),
              lt: tx.lt.toString(),
              prev_trans_lt: tx.prevTransactionLt.toString(),
              mc_block_seqno: 1,
              in_msg:
                tx.inMessage?.info.type === 'internal'
                  ? {
                      source: tx.inMessage.info.src.toRawString(),
                      bounced: tx.inMessage.info.bounced
                    }
                  : undefined,
              out_msgs: tx.outMessages.values().map((msg) => ({
                destination: msg.info.type === 'external-out' ? null : 'internal',
                message_content: { body: msg.body.toBoc().toString('base64') }
              })),
              description: {
                aborted: desc.aborted,
                compute_ph: {
                  success: desc.computePhase.type === 'vm' && desc.computePhase.success
                },
                action: desc.actionPhase && { success: desc.actionPhase.success }
              }
            };
          });
      }
    }
  });
  return {
    deployment,
    source: eventSource,
    write: counter.write,
    read: () => counter.read(owner.toRawString()),
    query: () => counter.query(owner.toRawString()),
    async failedWrite() {
      const tx = await send({
        to: destination,
        body: beginCell().storeUint(0x44554248, 32).endCell()
      });
      expect(tx.description.type === 'generic' && tx.description.aborted).toBe(true);
      expect(
        tx.outMessages.values().some((msg) => msg.info.type === 'internal' && msg.info.bounced)
      ).toBe(true);
    }
  };
}

const targets = [
  ...(process.env.DUBHE_COSMWASM_E2E === '1' ? [prepareCosmWasm] : []),
  ...(process.env.DUBHE_STARKNET_E2E === '1' ? [prepareStarknet] : []),
  ...(process.env.DUBHE_TON_E2E === '1' ? [prepareTon] : [])
];

it.runIf(targets.length > 0)(
  'deploys the same Counter definition, preserves u64 values and resumes committed events',
  async () => {
    const temp = await mkdtemp(path.join(tmpdir(), 'dubhe-extra-chains-'));
    const db = path.join(temp, 'index.sqlite');
    let index = new MultiChainIndex(db);
    const server = createIndexServer({ getRecord: (query) => index.getRecord(query) });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing index server port');
      const indexUrl = `http://127.0.0.1:${address.port}/record`;
      const fixtures = await Promise.all(targets.map((prepare) => prepare(temp, indexUrl)));
      const file = path.join(temp, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        file,
        createDeploymentManifest(
          dubheConfig.name,
          resources,
          fixtures.map(({ deployment }) => deployment)
        )
      );
      const manifest = await readDeploymentManifest(file);
      async function catchUp(source: EventSource, expectedCount: number) {
        let indexed = 0;
        const deadline = Date.now() + 75_000;
        do {
          const result = await index.sync(source);
          indexed += result.indexed;
          if (indexed >= expectedCount) return indexed;
          await sleep(300);
        } while (Date.now() < deadline);
        throw new Error(
          `${source.deployment.chain} index recovered ${indexed}/${expectedCount} writes`
        );
      }
      for (const [i, fixture] of fixtures.entries()) {
        expect(manifest.deployments[i]).toEqual(fixture.deployment);
        expect(await fixture.read()).toBeNull();
        await fixture.write(1n);
        expect(await catchUp(fixture.source, 1)).toBe(1);
        expect((await fixture.query())?.value).toEqual({ value: '1' });
        index.close();
        const final = 9007199254740993n + BigInt(i);
        try {
          await fixture.write(2n);
          await fixture.failedWrite?.();
          await fixture.write(final);
        } finally {
          index = new MultiChainIndex(db);
        }
        expect(await catchUp(fixture.source, 2)).toBe(2);
        expect((await index.sync(fixture.source)).indexed).toBe(0);
        expect(await fixture.read()).toEqual({ value: final.toString() });
        expect((await fixture.query())?.value).toEqual({ value: final.toString() });
        for (const untouched of fixtures.slice(i + 1)) expect(await untouched.query()).toBeNull();
        console.info(
          `${fixture.deployment.chain}: ${fixture.deployment.transaction}, recovered 2 writes, value ${final}`
        );
      }
      for (const [i, fixture] of fixtures.entries()) {
        expect((await fixture.query())?.value.value).toBe(
          (9007199254740993n + BigInt(i)).toString()
        );
      }
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      index.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
  540_000
);
