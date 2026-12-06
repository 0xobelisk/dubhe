import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign
} from 'node:crypto';
import { execFile } from 'node:child_process';
import { cp, readFile } from 'node:fs/promises';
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
import { codegenNear } from '@0xobelisk/sui-common';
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

export function dubheReceipts(outcome: NearTransactionOutcome, executor: string): NearOutcome[] {
  return outcome.receipts_outcome.filter(
    (receipt) =>
      receipt.outcome.executor_id === executor &&
      receipt.outcome.logs.some(
        (line) => line.startsWith('EVENT_JSON:') && line.includes('"standard":"dubhe"')
      )
  );
}

export async function prepareNear(root: string, temp: string, indexUrl: string) {
  const config = process.env;
  const payerFile = config.DUBHE_NEAR_SIGNER_FILE;
  const dataUrl = config.DUBHE_NEAR_DATA;
  if (!payerFile || !dataUrl) throw new Error('Set DUBHE_NEAR_SIGNER_FILE and DUBHE_NEAR_DATA');
  const allowPublic = config.DUBHE_NEAR_CHAIN_ID === 'testnet';
  const rpc = createNearRpc(
    testEndpoint(config.DUBHE_NEAR_RPC ?? 'http://127.0.0.1:3030', allowPublic)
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
  const payer = JSON.parse(await readFile(payerFile, 'utf8')) as {
    accountId: string;
    privateKey: string;
  };
  const creator = accountSigner(payer.accountId, createPrivateKey(payer.privateKey));
  const accountId = `ctr-${randomBytes(4).toString('hex')}.${payer.accountId}`;
  if (accountId.length > 64) throw new Error('NEAR fixture payer account ID is too long');
  const { privateKey } = generateKeyPairSync('ed25519');
  const contract = accountSigner(accountId, privateKey);

  const project = path.join(temp, 'near', dubheConfig.name);
  await cp(path.join(root, 'near/counter/src/lib.rs'), path.join(project, 'src/lib.rs'));
  await codegenNear(temp, dubheConfig);
  await cp(path.join(root, 'near/counter/Cargo.lock'), path.join(project, 'Cargo.lock'));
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
    path.join(targetDir, 'wasm32-unknown-unknown', 'release', dubheConfig.name + '.wasm')
  );

  const provision = await creator.signActions(accountId, rpc, [
    Buffer.of(0),
    Buffer.concat([Buffer.of(3), le(10n ** 24n, 16)]),
    Buffer.concat([Buffer.of(5, 0), contract.raw, le(0n, 8), Buffer.of(1)])
  ]);
  const created = await rpc.call<NearTransactionOutcome>('send_tx', {
    signed_tx_base64: provision.toString('base64'),
    wait_until: 'FINAL'
  });
  if (typeof created.status !== 'object' || !('SuccessValue' in created.status)) {
    throw new Error(`Failed to create NEAR fixture account in ${created.transaction.hash}`);
  }

  const resources = dubheConfig.resources!;
  const client = createClient({ rpc, chainId, resources, signer: contract.signer, indexUrl });
  const publication = await client.deploy(wasm);
  const publishReceipt = publication.receipts_outcome.find(
    ({ outcome }) => outcome.executor_id === accountId
  );
  if (!publishReceipt) throw new Error('NEAR deployment did not return a contract receipt');
  const block = await rpc.call<NearBlock>('block', { block_id: publishReceipt.block_hash });

  return {
    owner: accountId,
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
        blocksPerPoll,
        concurrentReads: allowPublic && !config.DUBHE_NEAR_DATA_KEY ? 2 : 4,
        readBlock: fetchReceiptBlock
      }),
    receiptHeight: async (receipt: NearOutcome): Promise<number> =>
      (await rpc.call<NearBlock>('block', { block_id: receipt.block_hash })).header.height
  };
}
