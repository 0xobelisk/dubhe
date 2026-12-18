import { base58 } from '@scure/base';
import { StrKey } from '@stellar/stellar-sdk';

const chains = ['sui', 'evm', 'solana', 'near', 'aptos', 'stellar', 'obelisk'] as const;
export type Chain = (typeof chains)[number];

export function isChain(value: unknown): value is Chain {
  return chains.some((chain) => chain === value);
}

export interface Deployment {
  chain: Chain;
  /** Native network ID, genesis hash or Stellar network passphrase hash. */
  chainId: string;
  /** Contract, package, program or account address, depending on the chain. */
  address: string;
}

export type Scalar = 'u8' | 'u32' | 'u64' | 'u128' | 'u256' | 'bool' | 'address';
export type ScalarValue = string | boolean;
export type RecordValue = Record<string, ScalarValue>;
export type ResourceDefinition = {
  fields: Record<string, string>;
  global?: boolean;
  keys?: string[];
};
export type Resources = Record<string, string | ResourceDefinition>;

export interface RecordQuery extends Deployment {
  resource: string;
  /** Omit for global resources. */
  owner?: string;
}

export interface IndexedRecord {
  value: RecordValue;
  transaction: string;
  receipt?: string;
  height: string;
}

export function normalizeAddress(chain: Chain, address: string): string {
  if (chain === 'stellar') {
    if (StrKey.isValidContract(address) || StrKey.isValidEd25519PublicKey(address)) return address;
    throw new Error(`Invalid Stellar address: ${address}`);
  }
  if (chain === 'near') {
    if (
      address.length >= 2 &&
      address.length <= 64 &&
      /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/.test(address)
    ) {
      return address;
    }
    throw new Error(`Invalid NEAR account ID: ${address}`);
  }
  if (chain === 'solana') {
    try {
      const bytes = base58.decode(address);
      if (bytes.length === 32) return base58.encode(bytes);
    } catch {
      // All malformed Base58 keys use the same error.
    }
    throw new Error(`Invalid Solana address: ${address}`);
  }
  const hex = address.toLowerCase().replace(/^0x/, '');
  const width = chain === 'evm' ? 40 : 64;
  if (!/^[0-9a-f]+$/.test(hex) || hex.length > width || (chain === 'evm' && hex.length !== width)) {
    throw new Error(`Invalid ${chain} address: ${address}`);
  }
  return '0x' + hex.padStart(width, '0');
}

export function normalizeDeployment(deployment: Deployment): Deployment {
  if (!isChain(deployment.chain)) {
    throw new Error('Unsupported chain');
  }
  const chainId = deployment.chainId;
  const validChainId = {
    evm: () => /^[1-9][0-9]*$/.test(chainId),
    aptos: () => /^(0|[1-9][0-9]{0,2})$/.test(chainId) && Number(chainId) <= 255,
    near: () => /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/.test(chainId),
    obelisk: () => /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/.test(chainId),
    stellar: () => /^[a-f0-9]{64}$/.test(chainId),
    sui: () => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(chainId),
    solana: () => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(chainId)
  }[deployment.chain]();
  if (!validChainId) throw new Error(`Invalid ${deployment.chain} chain ID`);
  if (deployment.chain === 'stellar' && !StrKey.isValidContract(deployment.address)) {
    throw new Error('Invalid Stellar contract address');
  }
  return { ...deployment, address: normalizeAddress(deployment.chain, deployment.address) };
}

const scalars: ReadonlySet<string> = new Set([
  'u8',
  'u32',
  'u64',
  'u128',
  'u256',
  'bool',
  'address'
]);

export function resourceSchemas(resources: Resources) {
  return Object.entries(resources).map(([name, definition]) => {
    const resource =
      typeof definition === 'string' ? { fields: { value: definition } } : definition;
    const fields = Object.entries(resource.fields);
    if (
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) ||
      resource.keys?.length ||
      !fields.length ||
      fields.some(([field, type]) => !/^[A-Za-z_][A-Za-z_0-9]*$/.test(field) || !scalars.has(type))
    ) {
      throw new Error(`Unsupported indexed resource: ${name}`);
    }
    return { name, fields: fields as [string, Scalar][], global: resource.global === true };
  });
}
