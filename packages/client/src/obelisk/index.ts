import { bcs } from '@mysten/sui-v2/bcs';
import { blake2b } from '@noble/hashes/blake2b';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils';
import { createIndexClient } from '../indexed/client';
import { normalizeAddress, normalizeDeployment } from '../indexed/types';
import type { ObeliskDeployment } from '../deployment';

export const OBELISK_PQ_DEVNET_CHAIN_ID = 'obelisk-commonware-pq-devnet';
export const OBELISK_PQ_PROTOCOL_VERSION_ED25519 = 0n;
export const OBELISK_PQ_PROTOCOL_VERSION_MLDSA65 = 1n;
export const OBELISK_PQ_MLDSA65_SCHEME_FLAG = 0x07;
export const OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN = 1952;
export const OBELISK_PQ_MLDSA65_SIGNATURE_LEN = 3309;
export const OBELISK_PQ_ALLOWLISTED_MOVE_PREFIX = new Uint8Array([0x0c, 0x44, 0x4d, 0x56, 0x31]);
export const OBELISK_PQ_TX_NAMESPACE_MLDSA65_V1 =
  'DUBHE_CHAIN_TRANSACTION_MLDSA65_SIGNATURE_V1';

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

/** FIPS 204 ML-DSA-65 signer compatible with `@mysten/sui` `MLDSA65Keypair` and Dubhe Wallet. */
export interface ObeliskMlDsa65Signer {
  getPublicKey(): { toRawBytes(): Uint8Array };
  sign(bytes: Uint8Array): Uint8Array | Promise<Uint8Array>;
}

export type ObeliskAllowlistedMoveCommand =
  | { kind: 'Publish'; expectedSha256: Uint8Array | string }
  | {
      kind: 'Call';
      module: string;
      function: string;
      sharedObjects?: readonly string[];
      pureArgs?: readonly (Uint8Array | string)[];
    };

export interface ObeliskPqReceipt {
  chain_id: string;
  digest: string;
  height: number;
  success: boolean;
  error?: string | null;
  event_count: number;
  post_state_root: string;
  signer_count: number;
  block_bcs_hex: string;
  move_execution?: Record<string, unknown> | null;
  finality_proof: {
    scheme: string;
    consensus_namespace: string;
    epoch: number;
    view: number;
    parent_view: number;
    block_digest: string;
    proposal_hex: string;
    signer_count: number;
    signer_indices: number[];
    signatures_hex: string[];
    certificate_hex: string;
  };
}

export interface ObeliskPqStatus {
  chain_id: string;
  height: number;
  consensus_scheme: string;
  consensus_namespace: string;
  post_state_root: string;
  committee_size: number;
  committee_mldsa65_public_keys: string[];
  committee_wots_c_epoch_roots: string[];
  move_worker_backend?: string;
  move_worker_allowlist_sha256?: string | null;
  protocol_versions: number[];
  pq_ready: boolean;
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
const pqNamespace = new TextEncoder().encode(OBELISK_PQ_TX_NAMESPACE_MLDSA65_V1);
const textEncoder = new TextEncoder();

function encodeUleb128(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid ULEB128 length');
  const out: number[] = [];
  let n = value;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n !== 0) byte |= 0x80;
    out.push(byte);
  } while (n !== 0);
  return Uint8Array.from(out);
}

function encodeBcsString(value: string): Uint8Array {
  const bytes = textEncoder.encode(value);
  return concatBytes(encodeUleb128(bytes.length), bytes);
}

/** Derive canonical 32-byte ML-DSA-65 address (`BLAKE2b-256(0x07 || pk_1952)`). */
export function deriveObeliskMlDsa65Address(publicKey: Uint8Array): Uint8Array {
  if (publicKey.length !== OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN) {
    throw new Error(
      `ML-DSA-65 public key must be ${OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN} bytes, got ${publicKey.length}`
    );
  }
  const flagged = new Uint8Array(1 + OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN);
  flagged[0] = OBELISK_PQ_MLDSA65_SCHEME_FLAG;
  flagged.set(publicKey, 1);
  return blake2b(flagged, { dkLen: 32 });
}

/** Encode generic `AllowlistedMoveCommand` (`\x0cDMV1` prefix + BCS body). */
export function encodeObeliskAllowlistedMoveCommand(
  cmd: ObeliskAllowlistedMoveCommand
): Uint8Array {
  if (cmd.kind === 'Publish') {
    const hash =
      typeof cmd.expectedSha256 === 'string'
        ? hexToBytes(cmd.expectedSha256.trim().replace(/^0x/i, ''))
        : cmd.expectedSha256;
    if (hash.length !== 32) {
      throw new Error(`AllowlistedMove Publish expectedSha256 must be 32 bytes, got ${hash.length}`);
    }
    return concatBytes(OBELISK_PQ_ALLOWLISTED_MOVE_PREFIX, Uint8Array.of(0), hash);
  }
  const sharedObjects = cmd.sharedObjects ?? [];
  const pureArgs = cmd.pureArgs ?? [];
  const sharedParts: Uint8Array[] = [encodeUleb128(sharedObjects.length)];
  for (const obj of sharedObjects) sharedParts.push(encodeBcsString(obj));
  const pureParts: Uint8Array[] = [encodeUleb128(pureArgs.length)];
  for (const arg of pureArgs) {
    const bytes = typeof arg === 'string' ? hexToBytes(arg.trim().replace(/^0x/i, '')) : arg;
    pureParts.push(encodeUleb128(bytes.length), bytes);
  }
  return concatBytes(
    OBELISK_PQ_ALLOWLISTED_MOVE_PREFIX,
    Uint8Array.of(1),
    encodeBcsString(cmd.module),
    encodeBcsString(cmd.function),
    ...sharedParts,
    ...pureParts
  );
}

/** Sign a domain-separated FIPS 204 ML-DSA-65 (`protocolVersion = 1`) Obelisk transaction. */
export async function signObeliskPqTransaction(params: {
  chainId: string;
  signer: ObeliskMlDsa65Signer;
  nonce: bigint | number;
  payload: Uint8Array;
}): Promise<{ senderHex: string; canonicalBytes: Uint8Array; canonicalHex: string }> {
  const pkBytes = params.signer.getPublicKey().toRawBytes();
  const sender = deriveObeliskMlDsa65Address(pkBytes);
  const nonce = typeof params.nonce === 'bigint' ? params.nonce : BigInt(params.nonce);
  const unsigned = envelope
    .serialize({
      chainId: params.chainId,
      sender,
      nonce,
      payload: params.payload,
      signature: new Uint8Array(),
      protocolVersion: OBELISK_PQ_PROTOCOL_VERSION_MLDSA65
    })
    .toBytes();
  const signingInput = concatBytes(encodeUleb128(pqNamespace.length), pqNamespace, unsigned);
  const rawSig = await params.signer.sign(signingInput);
  if (rawSig.length !== OBELISK_PQ_MLDSA65_SIGNATURE_LEN) {
    throw new Error(
      `ML-DSA-65 signature must be ${OBELISK_PQ_MLDSA65_SIGNATURE_LEN} bytes, got ${rawSig.length}`
    );
  }
  const fullSig = new Uint8Array(
    1 + OBELISK_PQ_MLDSA65_SIGNATURE_LEN + OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN
  );
  fullSig[0] = OBELISK_PQ_MLDSA65_SCHEME_FLAG;
  fullSig.set(rawSig, 1);
  fullSig.set(pkBytes, 1 + OBELISK_PQ_MLDSA65_SIGNATURE_LEN);
  const canonicalBytes = envelope
    .serialize({
      chainId: params.chainId,
      sender,
      nonce,
      payload: params.payload,
      signature: fullSig,
      protocolVersion: OBELISK_PQ_PROTOCOL_VERSION_MLDSA65
    })
    .toBytes();
  return {
    senderHex: `0x${bytesToHex(sender)}`,
    canonicalBytes,
    canonicalHex: bytesToHex(canonicalBytes)
  };
}

/** Full Dubhe Engine client for Obelisk PQ Chain (`dubhe-pq-node` + `dubhe-sui-move-worker`). */
export function createObeliskPqClient(config: {
  rpc: ObeliskRpc;
  chainId?: string;
  signer?: ObeliskMlDsa65Signer;
  indexUrl?: string;
}) {
  const chainId = config.chainId ?? OBELISK_PQ_DEVNET_CHAIN_ID;
  const { rpc } = config;
  const index = config.indexUrl && createIndexClient(config.indexUrl);

  async function getStatus(): Promise<ObeliskPqStatus> {
    const status = await rpc.call<ObeliskPqStatus>('dubhe_getStatus');
    if (status.chain_id !== chainId) throw new Error('Obelisk PQ RPC network mismatch');
    return status;
  }

  async function getAccountNonce(senderHex?: string): Promise<bigint> {
    const target =
      senderHex ??
      (config.signer
        ? `0x${bytesToHex(deriveObeliskMlDsa65Address(config.signer.getPublicKey().toRawBytes()))}`
        : undefined);
    if (!target) throw new Error('Sender address or ML-DSA-65 signer is required');
    const res = await rpc.call<{ sender: string; next_nonce: number }>('dubhe_getAccountNonce', [
      target
    ]);
    return BigInt(res.next_nonce);
  }

  async function submitAllowlistedMove(
    cmd: ObeliskAllowlistedMoveCommand,
    options?: { signer?: ObeliskMlDsa65Signer; nonce?: bigint | number }
  ): Promise<ObeliskPqReceipt> {
    const signer = options?.signer ?? config.signer;
    if (!signer) throw new Error('ML-DSA-65 signer is required to submit Obelisk PQ transactions');
    const senderHex = `0x${bytesToHex(deriveObeliskMlDsa65Address(signer.getPublicKey().toRawBytes()))}`;
    const nonce =
      options?.nonce !== undefined ? BigInt(options.nonce) : await getAccountNonce(senderHex);
    const payload = encodeObeliskAllowlistedMoveCommand(cmd);
    const signed = await signObeliskPqTransaction({ chainId, signer, nonce, payload });
    const receipt = await rpc.call<ObeliskPqReceipt>('dubhe_submitTransaction', [
      signed.canonicalHex
    ]);
    if (receipt.chain_id !== chainId) throw new Error('Obelisk PQ receipt chain_id mismatch');
    return receipt;
  }

  return {
    chainId,
    getStatus,
    getAccountNonce,
    getMoveState: () => rpc.call<Record<string, unknown> | null>('dubhe_getMoveState'),
    getReceipt: (digest: string) => rpc.call<ObeliskPqReceipt | null>('dubhe_getReceipt', [digest]),
    verifyFinalityProof: (digest: string) =>
      rpc.call<{ digest: string; verified: boolean; scheme: string; signer_count: number } | null>(
        'dubhe_verifyFinalityProof',
        [digest]
      ),
    getFinalizedEvents: (fromHeight: bigint | number, limit = 32) =>
      rpc.call<{ chainId: string; nextHeight: string; events: Record<string, unknown>[] }>(
        'dubhe_getFinalizedEvents',
        [fromHeight.toString(), limit]
      ),
    publishAllowlistedPackage: (
      expectedSha256: Uint8Array | string,
      options?: { signer?: ObeliskMlDsa65Signer; nonce?: bigint | number }
    ) => submitAllowlistedMove({ kind: 'Publish', expectedSha256 }, options),
    callMove: (
      params: {
        module: string;
        function: string;
        sharedObjects?: readonly string[];
        pureArgs?: readonly (Uint8Array | string)[];
      },
      options?: { signer?: ObeliskMlDsa65Signer; nonce?: bigint | number }
    ) => submitAllowlistedMove({ kind: 'Call', ...params }, options),
    inspectMoveCall: (params: {
      sender?: string;
      module: string;
      function: string;
      sharedObjects?: readonly string[];
      pureArgs?: readonly (Uint8Array | string)[];
    }) => {
      const sender =
        params.sender ??
        (config.signer
          ? `0x${bytesToHex(deriveObeliskMlDsa65Address(config.signer.getPublicKey().toRawBytes()))}`
          : '0x' + '00'.repeat(32));
      const pureArgsHex = (params.pureArgs ?? []).map((arg) =>
        typeof arg === 'string' ? arg.trim().replace(/^0x/i, '') : bytesToHex(arg)
      );
      return rpc.call<{
        ok: boolean;
        return_values_hex: string[];
      }>('dubhe_inspectMoveCall', [
        {
          sender,
          module: params.module,
          function: params.function,
          shared_objects: params.sharedObjects ?? [],
          pure_args_hex: pureArgsHex
        }
      ]);
    },
    query(deployment: ObeliskDeployment, resource: string, owner?: string) {
      if (!index) throw new Error('An index URL is required to query Obelisk records');
      if (deployment.chainId !== chainId) throw new Error('Obelisk deployment network mismatch');
      return index.getRecord({ ...deployment, resource, owner });
    }
  };
}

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
