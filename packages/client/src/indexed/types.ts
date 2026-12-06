import { base58, bech32 } from '@scure/base';
import { StrKey } from '@stellar/stellar-sdk';

const chains = [
  'sui',
  'evm',
  'solana',
  'near',
  'aptos',
  'stellar',
  'cosmwasm',
  'starknet',
  'ton'
] as const;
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
export type FieldValue = ScalarValue | readonly FieldValue[] | { [field: string]: FieldValue };
export type RecordValue = Record<string, FieldValue>;
export type Structs = Record<string, Record<string, string>>;
export type FieldType = Scalar | 'String' | 'vector<u32>' | { fields: [string, FieldType][] };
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
  /** Ordered resource key fields. Omit for unkeyed resources. */
  key?: readonly ScalarValue[];
}

export interface IndexedRecord {
  value: RecordValue;
  transaction: string;
  receipt?: string;
  height: string;
}

export function normalizeAddress(chain: Chain, address: string): string {
  if (chain === 'cosmwasm') {
    if (!address.includes('1') || address !== address.toLowerCase()) {
      throw new Error('Expected a lowercase Cosmos address');
    }
    const decoded = bech32.decode(address as `${string}1${string}`);
    const size = bech32.fromWords(decoded.words).length;
    if (size !== 20 && size !== 32) throw new Error('Invalid Cosmos address length');
    return address;
  }
  if (chain === 'starknet') {
    if (!/^0x[0-9a-f]{1,64}$/i.test(address) || BigInt(address) >= (1n << 251n) - 256n) {
      throw new Error('Invalid Starknet address');
    }
    return '0x' + BigInt(address).toString(16);
  }
  if (chain === 'ton') {
    const match = /^(0|-?[1-9][0-9]{0,9}):([0-9a-f]{64})$/i.exec(address);
    if (!match || BigInt(match[1]) < -2147483648n || BigInt(match[1]) > 2147483647n) {
      throw new Error('Invalid raw TON address');
    }
    return address.toLowerCase();
  }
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
    stellar: () => /^[a-f0-9]{64}$/.test(chainId),
    cosmwasm: () => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(chainId),
    starknet: () => /^0x[1-9a-f][0-9a-f]{0,62}$/.test(chainId),
    ton: () => /^[a-f0-9]{64}$/.test(chainId),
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

function parseResources<T>(resources: Resources, allowKeys: boolean, resolve: (type: string) => T) {
  return Object.entries(resources).map(([name, definition]) => {
    const resource =
      typeof definition === 'string' ? { fields: { value: definition } } : definition;
    const fields = Object.entries(resource.fields);
    const keys = resource.keys ?? [];
    if (
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) ||
      (!allowKeys && keys.length > 0) ||
      new Set(keys).size !== keys.length ||
      keys.some(
        (key) =>
          !Object.prototype.hasOwnProperty.call(resource.fields, key) ||
          !scalars.has(resource.fields[key])
      ) ||
      !fields.length ||
      fields.length === keys.length ||
      fields.some(([field]) => !/^[A-Za-z_][A-Za-z_0-9]*$/.test(field))
    ) {
      throw new Error(`Unsupported indexed resource: ${name}`);
    }
    return {
      name,
      fields: fields
        .filter(([field]) => !keys.includes(field))
        .map(([field, type]): [string, T] => [field, resolve(type)]),
      global: resource.global === true,
      ...(keys.length
        ? { keys: keys.map((key): [string, Scalar] => [key, resource.fields[key] as Scalar]) }
        : {})
    };
  });
}

export function resourceSchemas(resources: Resources, allowKeys = false) {
  return parseResources(resources, allowKeys, (type): Scalar => {
    if (!scalars.has(type)) throw new Error(`Unsupported indexed resource field type: ${type}`);
    return type as Scalar;
  });
}

export function structuredResourceSchemas(resources: Resources, structs: Structs = {}) {
  function resolve(type: string, ancestors: readonly string[] = []): FieldType {
    if (scalars.has(type)) return type as Scalar;
    if (type === 'String' || type === 'vector<u32>') return type;
    if (
      !Object.prototype.hasOwnProperty.call(structs, type) ||
      ancestors.includes(type) ||
      ancestors.length >= 8
    ) {
      throw new Error(`Unsupported indexed resource field type: ${type}`);
    }
    const fields = Object.entries(structs[type]);
    if (!fields.length || fields.some(([name]) => !/^[a-z][a-z0-9_]*$/.test(name))) {
      throw new Error(`Invalid struct layout: ${type}`);
    }
    return { fields: fields.map(([name, field]) => [name, resolve(field, [...ancestors, type])]) };
  }
  return parseResources(resources, true, (type) => resolve(type));
}

export function encodeRecordKey(key?: readonly ScalarValue[]): string {
  if (key === undefined) return '';
  if (
    !Array.isArray(key) ||
    !key.length ||
    key.some((part) => typeof part !== 'boolean' && (typeof part !== 'string' || part === ''))
  )
    throw new Error('Invalid indexed record key');
  return JSON.stringify(key);
}
