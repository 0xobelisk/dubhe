import { bcs } from '@mysten/sui-v2/bcs';
import { bytesToHex, concatBytes } from '@noble/hashes/utils';
import { createIndexClient } from '../indexed/client';
import { normalizeAddress, normalizeDeployment } from '../indexed/types';
import type { ObeliskDeployment } from '../deployment';

export function createObeliskRpc(endpoint: string, request: typeof fetch = fetch) {
  return {
    async call<T>(method: string, params: unknown[] = []): Promise<T> {
      const response = await request(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(20_000)
      });
      if (!response.ok) throw new Error(`Obelisk RPC HTTP ${response.status}`);
      const rpc = (await response.json()) as { result?: T; error?: { message: string } };
      if (rpc.error) throw new Error(`Obelisk RPC ${method}: ${rpc.error.message}`);
      if (!('result' in rpc)) throw new Error(`Missing Obelisk RPC result for ${method}`);
      return rpc.result as T;
    }
  };
}

export type ObeliskRpc = ReturnType<typeof createObeliskRpc>;

export interface ObeliskSigner {
  publicKey: Uint8Array;
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

const command = bcs.enum('ObeliskCounterCommand', {
  Publish: null,
  Create: bcs.struct('Create', { value: bcs.u64() }),
  Set: bcs.struct('Set', { value: bcs.u64() })
});
const envelope = bcs.struct('ObeliskTransaction', {
  chainId: bcs.string(),
  sender: bcs.fixedArray(32, bcs.u8()),
  nonce: bcs.u64(),
  payload: bcs.vector(bcs.u8()),
  signature: bcs.vector(bcs.u8()),
  protocolVersion: bcs.u64()
});
const namespace = new TextEncoder().encode('DUBHE_CHAIN_TRANSACTION_SIGNATURE_V0');

export function obeliskU64(value: string): bigint {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]{0,19})$/.test(value) ||
    BigInt(value) > 0xffffffffffffffffn
  )
    throw new Error('Invalid Obelisk u64');
  return BigInt(value);
}

export function createClient(config: {
  rpc: ObeliskRpc;
  chainId: string;
  signer?: ObeliskSigner;
  indexUrl?: string;
  finalityTimeoutMs?: number;
}) {
  const { rpc, chainId } = config;
  const index = config.indexUrl && createIndexClient(config.indexUrl);

  async function status() {
    const result = await rpc.call<{ chain_id: string; next_nonce: number }>('dubhe_getStatus');
    if (result.chain_id !== chainId) throw new Error('Obelisk RPC network mismatch');
    if (!Number.isSafeInteger(result.next_nonce) || result.next_nonce < 0) {
      throw new Error('Invalid Obelisk transaction nonce');
    }
    return result;
  }

  async function submit(nonce: bigint, payload: Uint8Array) {
    const signer = config.signer;
    if (signer?.publicKey.length !== 32) throw new Error('Obelisk requires an Ed25519 signer');
    const transaction = {
      chainId,
      sender: signer.publicKey,
      nonce,
      payload,
      signature: new Uint8Array(),
      protocolVersion: 0n
    };
    const unsigned = envelope.serialize(transaction).toBytes();
    const signature = await signer.sign(
      concatBytes(Uint8Array.of(namespace.length), namespace, unsigned)
    );
    if (signature.length !== 64) throw new Error('Invalid Obelisk signature');
    const signed = envelope.serialize({ ...transaction, signature }).toBytes();
    const result = await rpc.call<{ digest: string; accepted: boolean }>(
      'dubhe_submitTransaction',
      [bytesToHex(signed)]
    );
    if (!result.accepted || !/^[0-9a-f]{64}$/.test(result.digest)) {
      throw new Error('Obelisk did not accept the transaction');
    }
    return result.digest;
  }

  async function waitForTransaction(transaction: string) {
    const deadline = Date.now() + (config.finalityTimeoutMs ?? 60_000);
    do {
      const receipt = await rpc.call<{ digest: string; height: number | null }>(
        'dubhe_getTransaction',
        [transaction]
      );
      if (receipt.digest !== transaction) throw new Error('Obelisk returned the wrong transaction');
      if (receipt.height !== null) {
        if (!Number.isSafeInteger(receipt.height) || receipt.height < 1) {
          throw new Error('Invalid Obelisk transaction height');
        }
        return { transaction, height: BigInt(receipt.height) };
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    } while (Date.now() < deadline);
    throw new Error(`Obelisk transaction ${transaction} did not finalize`);
  }

  async function readCounter() {
    const response = await rpc.call<{
      deployment: Omit<ObeliskDeployment, 'chain'> & { owner: string };
      value: string;
    } | null>('dubhe_getCounterDeployment');
    if (!response) return null;
    const { owner, ...pointer } = response.deployment;
    if (pointer.chainId !== chainId) throw new Error('Obelisk RPC network mismatch');
    if (!/^[0-9a-f]{64}$/.test(pointer.transaction) || obeliskU64(pointer.startHeight) < 1n) {
      throw new Error('Invalid Obelisk deployment metadata');
    }
    const deployment: ObeliskDeployment = {
      ...pointer,
      ...normalizeDeployment({ ...pointer, chain: 'obelisk' }),
      chain: 'obelisk'
    };
    return {
      deployment,
      owner: normalizeAddress('obelisk', owner),
      value: { value: obeliskU64(response.value).toString() }
    };
  }

  return {
    readCounter,
    async deployCounter() {
      const { next_nonce } = await status();
      if (next_nonce !== 0) throw new Error('Obelisk PoC Counter requires a fresh network');
      const publish = await submit(0n, command.serialize({ Publish: true }).toBytes());
      const create = await submit(1n, command.serialize({ Create: { value: 7n } }).toBytes());
      await waitForTransaction(create);
      const counter = await readCounter();
      if (!counter || counter.deployment.transaction !== publish) {
        throw new Error('Missing finalized Obelisk Counter deployment');
      }
      return counter;
    },
    async setCounter(value: bigint) {
      const { next_nonce } = await status();
      const transaction = await submit(
        BigInt(next_nonce),
        command.serialize({ Set: { value: obeliskU64(value.toString()) } }).toBytes()
      );
      return waitForTransaction(transaction);
    },
    query(deployment: ObeliskDeployment, owner: string) {
      if (!index) throw new Error('An index URL is required to query Obelisk records');
      if (deployment.chainId !== chainId) throw new Error('Obelisk deployment network mismatch');
      return index.getRecord({ ...deployment, resource: 'counter', owner });
    }
  };
}
