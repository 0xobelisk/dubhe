import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  Address,
  beginCell,
  Cell,
  external,
  internal,
  SendMode,
  storeMessage,
  toNano,
  TupleReader
} from '@ton/core';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { WalletContractV4 } from '@ton/ton';
import { runTolkCompiler } from '@ton/tolk-js';
import { createDeploymentManifest } from '@0xobelisk/client/deployment';
import {
  createIndexServer,
  createTonCenterHistory,
  createTonSource,
  MultiChainIndex,
  readDeploymentManifest,
  writeDeploymentManifest
} from '@0xobelisk/client/indexer';
import { createClient, createTonRpc, type TonSigner } from '@0xobelisk/client/ton';
import { codegenTon } from '@0xobelisk/sui-common';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../counter64.config';
import { sleep } from './setup';

const api = 'https://testnet.toncenter.com';
const genesis = '823f81f306ff02694f935cf5021548e3ce2b86b529812af6a12148879e95a128';
const resources = dubheConfig.resources!;

function tonCenter() {
  let lastRequest = 0;
  const apiKey = process.env.DUBHE_TON_CENTER_API_KEY;
  // Keep anonymous requests below the public limit. The test issues them serially.
  const request: typeof fetch = async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      await sleep(Math.max(0, lastRequest + 1_150 - Date.now()));
      lastRequest = Date.now();
      const headers = new Headers(init?.headers);
      if (apiKey) headers.set('X-API-Key', apiKey);
      const response = await fetch(input, { ...init, headers });
      if (response.status !== 429 || attempt === 3) return response;
      await response.body?.cancel();
      await sleep(2_000 * (attempt + 1));
    }
  };
  const rpc = createTonRpc(api + '/api/v2/jsonRPC', request);
  const history = createTonCenterHistory({ rpc, apiV3: api + '/api/v3', request });
  return { rpc, history };
}

async function waitFor<T>(description: string, read: () => Promise<T | undefined>) {
  const deadline = Date.now() + 100_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(1_250);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

function hashHex(hash: string) {
  return /^[a-f\d]{64}$/i.test(hash)
    ? hash.toLowerCase()
    : Buffer.from(hash, 'base64').toString('hex');
}

it.runIf(process.env.DUBHE_TON_TESTNET_E2E === '1')(
  'signs Counter transactions on TON testnet and recovers the exact TON Center events after restart',
  async () => {
    const mnemonicFile = process.env.DUBHE_TON_TESTNET_MNEMONIC_FILE;
    if (!mnemonicFile)
      throw new Error(
        'Set DUBHE_TON_TESTNET_MNEMONIC_FILE to a funded testnet wallet mnemonic file'
      );
    const keys = await mnemonicToPrivateKey(
      (await readFile(mnemonicFile, 'utf8')).trim().split(/\s+/)
    );
    const wallet = WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey });
    const owner = wallet.address.toRawString();
    const { rpc, history } = tonCenter();
    expect((await history.finalizedHead()).chainId).toBe(genesis);

    const walletState = () =>
      rpc<{
        balance: string;
        account_state: string;
        seqno?: number;
        last_transaction_id: { lt: string };
      }>('getWalletInformation', { address: owner });
    const walletBalance = BigInt((await walletState()).balance);
    if (walletBalance < toNano('0.25')) {
      throw new Error(
        `Fund ${wallet.address.toString({
          testOnly: true,
          bounceable: false
        })} with testnet GRAM before running (balance: ${walletBalance} nanotons)`
      );
    }
    const signer: TonSigner = {
      async sendAndConfirm({ to, body, init }) {
        const state = await walletState();
        const active = state.account_state === 'active';
        if (active && !Number.isSafeInteger(state.seqno))
          throw new Error('Invalid TON wallet sequence number');
        const seqno = active ? state.seqno! : 0;
        const signed = wallet.createTransfer({
          seqno,
          secretKey: keys.secretKey,
          sendMode: SendMode.PAY_GAS_SEPARATELY,
          messages: [internal({ to, body, init, bounce: !init, value: toNano('0.05') })]
        });
        const envelope = beginCell()
          .store(
            storeMessage(
              external({
                to: wallet.address,
                body: signed,
                init: active ? undefined : wallet.init
              })
            )
          )
          .endCell();
        await rpc('sendBoc', { boc: envelope.toBoc().toString('base64') });

        // Match the unique signed body first, then follow the precise internal message.
        const bodyHash = signed.hash().toString('hex');
        const outbound = await waitFor('signed wallet transaction', async () => {
          const page = await history.transactions(
            owner,
            BigInt(state.last_transaction_id.lt) + 1n,
            20
          );
          const walletTx = page.find((tx) => {
            const body = tx.in_msg?.message_content?.body;
            return body && Cell.fromBase64(body).hash().toString('hex') === bodyHash;
          });
          if (!walletTx) return;
          const msg = walletTx.out_msgs.find(
            (item) => item.destination && Address.parse(item.destination).equals(to)
          );
          if (!msg?.hash || walletTx.description.aborted)
            throw new Error('Signed wallet transaction failed to send the Counter message');
          return { hash: hashHex(msg.hash), lt: BigInt(msg.created_lt ?? walletTx.lt) };
        });
        return waitFor('finalized Counter destination transaction', async () => {
          const page = await history.transactions(to.toRawString(), outbound.lt, 20);
          const tx = page.find(
            (item) => item.in_msg?.hash && hashHex(item.in_msg.hash) === outbound.hash
          );
          if (!tx || tx.emulated || !tx.mc_block_seqno) return;
          if ((await history.finalizedHead()).seqno < tx.mc_block_seqno) return;
          if (
            tx.description.aborted ||
            !tx.description.compute_ph?.success ||
            !tx.description.action?.success
          ) {
            throw new Error(`Counter destination transaction failed: ${hashHex(tx.hash)}`);
          }
          return { address: to, lt: BigInt(tx.lt), transaction: hashHex(tx.hash) };
        });
      }
    };

    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-ton-testnet-'));
    const db = path.join(dir, 'index.sqlite');
    let index: MultiChainIndex | undefined = new MultiChainIndex(db);
    const server = createIndexServer({ getRecord: (query) => index?.getRecord(query) ?? null });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const port = server.address();
      if (!port || typeof port === 'string') throw new Error('Missing index server port');
      const client = createClient({
        chainId: genesis,
        resources,
        signer,
        indexUrl: `http://127.0.0.1:${port.port}/record`,
        reader: {
          chainId: async () => (await history.finalizedHead()).chainId,
          async getValue(address, owner) {
            const slice = beginCell().storeAddress(owner).endCell();
            const result = await rpc<{ exit_code: number; stack: [string, string][] }>(
              'runGetMethod',
              {
                address: address.toRawString(),
                method: 'get_value',
                stack: [['tvm.Slice', slice.toBoc().toString('base64')]]
              }
            );
            if (result.exit_code !== 0 || result.stack.some(([type]) => type !== 'num'))
              throw new Error('Invalid Counter getter result');
            return new TupleReader(
              result.stack.map(([, value]) => ({
                type: 'int',
                value: value.startsWith('-') ? -BigInt(value.slice(1)) : BigInt(value)
              }))
            );
          }
        }
      });
      await codegenTon(dir, dubheConfig);
      const tolk = await readFile(path.join(dir, 'ton', dubheConfig.name, 'counter.tolk'), 'utf8');
      const compiled = await runTolkCompiler({
        entrypointFileName: 'counter.tolk',
        fsReadCallback: () => tolk
      });
      if (compiled.status === 'error') throw new Error(compiled.message);
      const deployment = await client.deploy(Cell.fromBase64(compiled.codeBoc64));
      console.info('TON testnet deployment', deployment);
      const manifest = path.join(dir, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        manifest,
        createDeploymentManifest(dubheConfig.name, resources, [deployment])
      );
      const [saved] = (await readDeploymentManifest(manifest)).deployments;
      expect(saved).toEqual(deployment);
      const counter = client.contract(saved.address);
      // Use single-row pages to exercise the LT boundary on the live API.
      const source = createTonSource({
        ...saved,
        history,
        fromLt: BigInt(saved.startHeight),
        resources,
        transactionsPerPoll: 1
      });
      const catchUp = (lt: bigint, expected: number) => {
        let count = 0;
        return waitFor(`indexed Counter write at ${lt}`, async () => {
          const result = await index!.sync(source);
          count += result.indexed;
          if ((await counter.query(owner))?.height !== lt.toString()) return;
          expect(count).toBe(expected);
          return true;
        });
      };
      const first = await counter.write(1n);
      await catchUp(first.lt, 1);
      expect((await counter.query(owner))?.value).toEqual({ value: '1' });
      index.close();
      index = undefined;

      const second = await counter.write(2n);
      const final = 9007199254740993n;
      const third = await counter.write(final);
      expect(await counter.query(owner)).toBeNull();
      index = new MultiChainIndex(db);
      await catchUp(third.lt, 2);
      expect((await index.sync(source)).indexed).toBe(0);
      expect(await counter.read(owner)).toEqual({ value: final.toString() });
      expect((await counter.query(owner))?.value).toEqual({ value: final.toString() });
      const { DatabaseSync } = createRequire(import.meta.url)(
        'node:sqlite'
      ) as typeof import('node:sqlite');
      const persisted = new DatabaseSync(db, { readOnly: true });
      try {
        expect(
          persisted
            .prepare('SELECT transaction_id, height FROM events ORDER BY CAST(height AS INTEGER)')
            .all()
        ).toEqual(
          [first, second, third].map(({ transaction, lt }) => ({
            transaction_id: transaction,
            height: lt.toString()
          }))
        );
      } finally {
        persisted.close();
      }
      console.info(
        'TON testnet indexed writes',
        [first, second, third].map(({ transaction, lt }) => ({ transaction, lt: lt.toString() }))
      );
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      index?.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  480_000
);
