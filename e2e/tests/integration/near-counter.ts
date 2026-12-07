import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign
} from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fromBase58, toBase58 } from '@mysten/sui/utils';
import {
  createClient,
  createNearRpc,
  type NearAction,
  type NearBlock,
  type NearOutcome,
  type NearRpc,
  type NearSigner,
  type NearTransactionOutcome
} from '@0xobelisk/client/near';
import { createNearDataReader, createNearSource } from '@0xobelisk/client/indexer';
import type { NearDeployment } from '@0xobelisk/client/deployment';
import { billingResource, codegenNear, type DubheConfig } from '@0xobelisk/sui-common';
import { dubheConfig } from '../../counter.config';

const run = promisify(execFile);

function le(value: bigint, length: number) {
  const buffer = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    buffer[i] = Number(value & 255n);
    value >>= 8n;
  }
  if (value !== 0n) throw new Error('NEAR fixture integer exceeds its wire width');
  return buffer;
}

function bytes(value: Uint8Array | string) {
  const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return Buffer.concat([le(BigInt(data.length), 4), data]);
}

function action(value: NearAction) {
  if (value.type === 'deployContract') return Buffer.concat([Buffer.of(1), bytes(value.code)]);
  return Buffer.concat([
    Buffer.of(2),
    bytes(value.method),
    bytes(JSON.stringify(value.args)),
    le(value.gas, 8),
    le(value.deposit, 16)
  ]);
}

function accountSigner(accountId: string, privateKey: ReturnType<typeof createPrivateKey>) {
  const raw = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32);
  const publicKey = 'ed25519:' + toBase58(raw);
  async function signActions(receiverId: string, rpc: NearRpc, actions: readonly Buffer[]) {
    const access = await rpc.call<{ nonce: number | string; block_hash: string }>('query', {
      request_type: 'view_access_key',
      finality: 'final',
      account_id: accountId,
      public_key: publicKey
    });
    const transaction = Buffer.concat([
      bytes(accountId),
      Buffer.of(0),
      raw,
      le(BigInt(access.nonce) + 1n, 8),
      bytes(receiverId),
      fromBase58(access.block_hash),
      le(BigInt(actions.length), 4),
      ...actions
    ]);
    const digest = createHash('sha256').update(transaction).digest();
    return Buffer.concat([transaction, Buffer.of(0), sign(null, digest, privateKey)]);
  }
  const signer: NearSigner = {
    accountId,
    signTransaction({ receiverId, actions, rpc }) {
      return signActions(receiverId, rpc, actions.map(action));
    }
  };
  return { signer, signActions, raw };
}

function testEndpoint(value: string, allowPublic: boolean) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Invalid NEAR fixture endpoint');
  if (
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    (!allowPublic || url.protocol !== 'https:')
  ) {
    throw new Error('Public NEAR fixture endpoints require DUBHE_NEAR_CHAIN_ID=testnet');
  }
  return url.href;
}

const fetchFixtureRpc: typeof fetch = async (url, options) => {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
    if (response.status !== 429 || attempt >= 6) return response;
    const retryAfter = Number(response.headers.get('retry-after'));
    const delay = Math.min(30_000, Math.max(1_000 * 2 ** attempt, retryAfter * 1_000 || 0));
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
};

export function dubheReceipts(outcome: NearTransactionOutcome, executor: string): NearOutcome[] {
  return outcome.receipts_outcome.filter(
    (receipt) =>
      receipt.outcome.executor_id === executor &&
      receipt.outcome.logs.some(
        (line) => line.startsWith('EVENT_JSON:') && line.includes('"standard":"dubhe"')
      )
  );
}

export async function prepareNear(
  root: string,
  temp: string,
  indexUrl: string,
  appConfig: DubheConfig = dubheConfig,
  billingSource?: string
) {
  const config = process.env;
  const payerFile = config.DUBHE_NEAR_SIGNER_FILE;
  const payerJson = config.DUBHE_NEAR_SIGNER_JSON;
  const dataUrl = config.DUBHE_NEAR_DATA;
  if ((!payerFile && !payerJson) || !dataUrl)
    throw new Error('Set a NEAR fixture signer and DUBHE_NEAR_DATA');
  const allowPublic = config.DUBHE_NEAR_CHAIN_ID === 'testnet';
  const rpc = createNearRpc(
    testEndpoint(config.DUBHE_NEAR_RPC ?? 'http://127.0.0.1:3030', allowPublic),
    fetchFixtureRpc
  );
  const { chain_id: chainId } = await rpc.call<{ chain_id: string }>('status', []);
  if (
    chainId === 'mainnet' ||
    (config.DUBHE_NEAR_CHAIN_ID && chainId !== config.DUBHE_NEAR_CHAIN_ID)
  ) {
    throw new Error('NEAR fixture refuses to write to this network');
  }
  const readBlock = createNearDataReader({
    url: testEndpoint(dataUrl, allowPublic),
    apiKey: config.DUBHE_NEAR_DATA_KEY
  });
  let nextReceiptRequest = Date.now();
  const fetchReceiptBlock = async (height: number) => {
    for (let attempt = 0; ; attempt++) {
      if (allowPublic && !config.DUBHE_NEAR_DATA_KEY) {
        const now = Date.now();
        const start = Math.max(now, nextReceiptRequest);
        nextReceiptRequest = start + 1_200;
        if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
      }
      try {
        return await readBlock(height);
      } catch (error) {
        if (attempt >= 8) throw error;
        const delay = Math.min(15_000, 1_000 * 2 ** attempt);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  };
  // Receipt outcomes are finalized, so replay can reuse the same feed responses.
  const blocks = new Map<number, ReturnType<typeof fetchReceiptBlock>>();
  function readReceiptBlock(height: number) {
    const cached = blocks.get(height);
    if (cached) return cached;
    const read = fetchReceiptBlock(height).catch((error) => {
      blocks.delete(height);
      throw error;
    });
    blocks.set(height, read);
    return read;
  }
  const payer = JSON.parse(payerJson ?? (await readFile(payerFile!, 'utf8'))) as {
    accountId: string;
    privateKey: string;
  };
  const creator = accountSigner(payer.accountId, createPrivateKey(payer.privateKey));
  const accountId = `ctr-${randomBytes(4).toString('hex')}.${payer.accountId}`;
  if (accountId.length > 64) throw new Error('NEAR fixture payer account ID is too long');
  const { privateKey } = generateKeyPairSync('ed25519');
  const contract = accountSigner(accountId, privateKey);

  const project = path.join(temp, 'near', appConfig.name);
  await cp(
    billingSource ?? path.join(root, 'near', appConfig.name, 'src/lib.rs'),
    path.join(project, 'src/lib.rs')
  );
  await codegenNear(temp, appConfig);
  const lock = await readFile(path.join(root, 'near/counter/Cargo.lock'), 'utf8');
  await writeFile(
    path.join(project, 'Cargo.lock'),
    lock.replace('name = "counter"', 'name = "' + appConfig.name + '"')
  );
  const targetDir = path.join(project, 'target');
  await run(
    config.DUBHE_NEAR_CARGO_BIN ?? 'cargo',
    [
      'build',
      '--locked',
      '--release',
      '--target',
      'wasm32-unknown-unknown',
      '--target-dir',
      targetDir
    ],
    { cwd: project, timeout: 300_000 }
  );
  const wasm = await readFile(
    path.join(targetDir, 'wasm32-unknown-unknown', 'release', appConfig.name + '.wasm')
  );

  // Fund the deployed Wasm and leave room for the fixture's account metadata and records.
  const deposit = BigInt(Math.max(100_000, wasm.length + 20_000)) * 10n ** 19n;
  const provision = await creator.signActions(accountId, rpc, [
    Buffer.of(0),
    Buffer.concat([Buffer.of(3), le(deposit, 16)]),
    Buffer.concat([Buffer.of(5, 0), contract.raw, le(0n, 8), Buffer.of(1)])
  ]);
  const created = await rpc.call<NearTransactionOutcome>('send_tx', {
    signed_tx_base64: provision.toString('base64'),
    wait_until: 'FINAL'
  });
  if (typeof created.status !== 'object' || !('SuccessValue' in created.status)) {
    throw new Error(`Failed to create NEAR fixture account in ${created.transaction.hash}`);
  }

  const resources = billingSource
    ? { ...appConfig.resources, dubhe_billing: billingResource }
    : appConfig.resources ?? {};
  const { structs } = appConfig;
  const clientFor = (signer: NearSigner) =>
    createClient({ rpc, chainId, resources, structs, signer, indexUrl });
  const client = clientFor(contract.signer);
  const publication = await client.deploy(wasm);
  const publishReceipt = publication.receipts_outcome.find(
    ({ outcome }) => outcome.executor_id === accountId
  );
  if (!publishReceipt) throw new Error('NEAR deployment did not return a contract receipt');
  const block = await rpc.call<NearBlock>('block', { block_id: publishReceipt.block_hash });

  return {
    owner: accountId,
    payer: payer.accountId,
    async provisionBillingTreasury(id: string) {
      if (!id.endsWith('.' + payer.accountId) || id.length > 64)
        throw new Error('NEAR fixture treasury must be a short child of its test payer');
      const provision = await creator.signActions(id, rpc, [
        Buffer.of(0),
        Buffer.concat([Buffer.of(3), le(10n ** 22n, 16)]),
        Buffer.concat([Buffer.of(5, 0), creator.raw, le(0n, 8), Buffer.of(1)])
      ]);
      const created = await rpc.call<NearTransactionOutcome>('send_tx', {
        signed_tx_base64: provision.toString('base64'),
        wait_until: 'FINAL'
      });
      if (typeof created.status !== 'object' || !('SuccessValue' in created.status))
        throw new Error(`Failed to provision test treasury in ${created.transaction.hash}`);
    },
    async balance(id: string) {
      const { amount } = await rpc.call<{ amount: string }>('query', {
        request_type: 'view_account',
        account_id: id,
        finality: 'final'
      });
      return BigInt(amount);
    },
    payerContract: clientFor(creator.signer).contract(accountId),
    deployment: {
      chain: 'near',
      chainId,
      address: accountId,
      transaction: publication.transaction.hash,
      startHeight: block.header.height.toString()
    } satisfies NearDeployment,
    contract: (entry: NearDeployment) => client.contract(entry.address),
    source: (entry: NearDeployment, blocksPerPoll = 8, throughHeight?: number) =>
      createNearSource({
        rpc:
          throughHeight === undefined
            ? rpc
            : {
                async call<T>(method: string, params: unknown) {
                  if (
                    method === 'block' &&
                    (params as { finality?: string })?.finality === 'final'
                  ) {
                    const latest = await rpc.call<NearBlock>(method, params);
                    if (latest.header.height > throughHeight) {
                      return rpc.call<T>(method, { block_id: throughHeight });
                    }
                    return latest as T;
                  }
                  return rpc.call<T>(method, params);
                }
              },
        chainId: entry.chainId,
        accountId: entry.address,
        fromBlock: BigInt(entry.startHeight),
        resources,
        structs,
        blocksPerPoll,
        concurrentReads: 4,
        readBlock: readReceiptBlock
      }),
    receiptHeight: async (receipt: NearOutcome): Promise<number> =>
      (await rpc.call<NearBlock>('block', { block_id: receipt.block_hash })).header.height
  };
}
