import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import {
  isChain,
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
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

export interface ObeliskDeployment extends DeploymentPointer {
  chain: 'obelisk';
  allowlistSha256?: string;
  dappHubId?: string;
  dappStorageId?: string;
}

export type DeploymentEntry =
  | SuiDeployment
  | EvmDeployment
  | SolanaDeployment
  | NearDeployment
  | AptosDeployment
  | StellarDeployment
  | ObeliskDeployment;

export interface DeploymentManifest {
  version: 1;
  project: string;
  schemaHash: string;
  deployments: DeploymentEntry[];
}

export function schemaFingerprint(resources: Resources): string {
  const schemas = resourceSchemas(resources).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  // Field order is part of the event wire format.
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(schemas))));
}

export function createDeploymentManifest(
  project: string,
  resources: Resources,
  deployments: readonly DeploymentEntry[] = []
): DeploymentManifest {
  return parseDeploymentManifest({
    version: 1,
    project,
    schemaHash: schemaFingerprint(resources),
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
  if (chain === 'obelisk') {
    const out: ObeliskDeployment = { ...pointer, chain };
    if (entry.allowlistSha256 !== undefined) {
      const sha = string(entry.allowlistSha256, 'allowlistSha256').toLowerCase().replace(/^0x/, '');
      if (!/^[a-f0-9]{64}$/.test(sha)) throw new Error('Invalid Obelisk allowlistSha256');
      out.allowlistSha256 = sha;
    }
    if (entry.dappHubId !== undefined) {
      out.dappHubId = normalizeAddress('obelisk', string(entry.dappHubId, 'dappHubId'));
    }
    if (entry.dappStorageId !== undefined) {
      out.dappStorageId = normalizeAddress('obelisk', string(entry.dappStorageId, 'dappStorageId'));
    }
    return out;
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
  resources: Resources
) {
  if (manifest.project !== project || manifest.schemaHash !== schemaFingerprint(resources)) {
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
