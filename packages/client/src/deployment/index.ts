import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import {
  isChain,
  normalizeAddress,
  normalizeDeployment,
  structuredResourceSchemas,
  type Structs,
  type Chain,
  type Deployment,
  type Resources
} from '../indexed/types';

interface DeploymentPointer extends Deployment {
  /** First checkpoint, block, slot or ledger version to index, inclusive. */
  startHeight: string;
  transaction: string;
}

export interface SuiDeployment extends DeploymentPointer {
  chain: 'sui';
  frameworkPackageIds: string[];
  dappHubId: string;
  dappStorageId: string;
}

export interface EvmDeployment extends DeploymentPointer {
  chain: 'evm';
  billing?: {
    mode: 'developer_pays';
    asset: 'native';
    treasury: string;
    baseFee: string;
    byteFee: string;
  };
}

export interface SolanaDeployment extends DeploymentPointer {
  chain: 'solana';
}

export interface NearDeployment extends DeploymentPointer {
  chain: 'near';
}

export interface AptosDeployment extends DeploymentPointer {
  chain: 'aptos';
}

export interface StellarDeployment extends DeploymentPointer {
  chain: 'stellar';
}

export interface CosmWasmDeployment extends DeploymentPointer {
  chain: 'cosmwasm';
}

export interface StarknetDeployment extends DeploymentPointer {
  chain: 'starknet';
}

export interface TonDeployment extends DeploymentPointer {
  chain: 'ton';
}

export type DeploymentEntry =
  | SuiDeployment
  | EvmDeployment
  | SolanaDeployment
  | NearDeployment
  | AptosDeployment
  | StellarDeployment
  | CosmWasmDeployment
  | StarknetDeployment
  | TonDeployment;

export interface DeploymentManifest {
  version: 1;
  project: string;
  schemaHash: string;
  deployments: DeploymentEntry[];
}

export function schemaFingerprint(resources: Resources, structs?: Structs): string {
  const schemas = structuredResourceSchemas(resources, structs).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  // Field order is part of the event wire format.
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(schemas))));
}

export function createDeploymentManifest(
  project: string,
  resources: Resources,
  deployments: readonly DeploymentEntry[] = [],
  structs?: Structs
): DeploymentManifest {
  return parseDeploymentManifest({
    version: 1,
    project,
    schemaHash: schemaFingerprint(resources, structs),
    deployments
  });
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected a deployment manifest object');
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim())
    throw new Error(`Missing deployment field: ${field}`);
  return value;
}

function parseEntry(value: unknown): DeploymentEntry {
  const entry = object(value);
  const chain = entry.chain;
  if (!isChain(chain)) {
    throw new Error('Unsupported deployment chain');
  }
  const normalized = normalizeDeployment({
    chain,
    chainId: string(entry.chainId, 'chainId'),
    address: string(entry.address, 'address')
  });
  const startHeight = string(entry.startHeight, 'startHeight');
  if (!/^(0|[1-9][0-9]*)$/.test(startHeight)) throw new Error('Invalid deployment start height');
  const pointer = {
    ...normalized,
    startHeight,
    transaction: string(entry.transaction, 'transaction')
  };
  if (chain === 'sui') {
    if (!Array.isArray(entry.frameworkPackageIds) || !entry.frameworkPackageIds.length) {
      throw new Error('Missing Sui framework package IDs');
    }
    return {
      ...pointer,
      chain,
      frameworkPackageIds: entry.frameworkPackageIds.map((id) =>
        normalizeAddress('sui', string(id, 'framework package ID'))
      ),
      dappHubId: normalizeAddress('sui', string(entry.dappHubId, 'dappHubId')),
      dappStorageId: normalizeAddress('sui', string(entry.dappStorageId, 'dappStorageId'))
    };
  }
  if (chain === 'evm' && entry.billing !== undefined) {
    const billing = object(entry.billing);
    if (billing.mode !== 'developer_pays' || billing.asset !== 'native')
      throw new Error('Unsupported EVM deployment billing');
    const treasury = normalizeAddress('evm', string(billing.treasury, 'billing treasury'));
    const baseFee = string(billing.baseFee, 'billing base fee');
    const byteFee = string(billing.byteFee, 'billing byte fee');
    if (
      /^0x0{40}$/.test(treasury) ||
      ![baseFee, byteFee].every((fee) => /^(0|[1-9][0-9]{0,77})$/.test(fee)) ||
      BigInt(baseFee) + BigInt(byteFee) >= 1n << 256n ||
      (baseFee === '0' && byteFee === '0')
    )
      throw new Error('Invalid EVM deployment billing');
    return {
      ...pointer,
      chain,
      billing: { mode: 'developer_pays', asset: 'native', treasury, baseFee, byteFee }
    };
  }
  return { ...pointer, chain };
}

export function parseDeploymentManifest(input: unknown): DeploymentManifest {
  const value = object(input);
  if (value.version !== 1 || !Array.isArray(value.deployments)) {
    throw new Error('Unsupported deployment manifest version or entries');
  }
  const project = string(value.project, 'project');
  const schemaHash = string(value.schemaHash, 'schemaHash');
  if (!/^[a-f0-9]{64}$/.test(schemaHash)) throw new Error('Invalid deployment schema fingerprint');
  const deployments = value.deployments.map(parseEntry);
  const scopes = new Set(deployments.map(({ chain, chainId }) => `${chain}:${chainId}`));
  if (scopes.size !== deployments.length)
    throw new Error('Duplicate chain and network in deployment manifest');
  return { version: 1, project, schemaHash, deployments };
}

export function assertDeploymentSchema(
  manifest: DeploymentManifest,
  project: string,
  resources: Resources,
  structs?: Structs
) {
  if (
    manifest.project !== project ||
    manifest.schemaHash !== schemaFingerprint(resources, structs)
  ) {
    throw new Error('Deployment manifest does not match the Dubhe project schema');
  }
}

export function getDeployment<C extends Chain>(
  manifest: DeploymentManifest,
  chain: C,
  chainId: string
): Extract<DeploymentEntry, { chain: C }> {
  const entry = manifest.deployments.find(
    (deployment): deployment is Extract<DeploymentEntry, { chain: C }> =>
      deployment.chain === chain && deployment.chainId === chainId
  );
  if (!entry) throw new Error(`No ${chain} deployment for chain ID ${chainId}`);
  return entry;
}
