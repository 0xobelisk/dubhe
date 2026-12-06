import { createIndexClient } from '../indexed/client';
import {
  normalizeAddress,
  normalizeDeployment,
  structuredResourceSchemas,
  type Deployment,
  type Resources,
  type RecordValue,
  type Structs,
  type ScalarValue
} from '../indexed/types';
import { decodeWords, encodeCall, encodeWord } from './abi';
import { decodePayload, encodeStructuredCall, type AbiArgument } from './structured-abi';
import { createEvmRpc, quantity, type RpcRequest } from './rpc';

export interface EvmTransaction {
  from: string;
  to?: string;
  data: string;
  chainId: string;
  value?: string;
}

export interface EvmSigner {
  address: string;
  sendTransaction(transaction: EvmTransaction): Promise<string>;
}

interface Receipt {
  status: string;
  transactionHash: string;
  blockNumber: string;
  contractAddress: string | null;
}

type Method = {
  name: string;
  inputs?: readonly string[];
  args?: readonly AbiArgument[];
};

export function createClient(config: {
  chainId: string;
  rpc: string | RpcRequest;
  resources: Resources;
  structs?: Structs;
  signer?: EvmSigner;
  indexUrl?: string;
}) {
  if (!/^[1-9][0-9]*$/.test(config.chainId)) throw new Error('Invalid EVM chain ID');
  const rpc = typeof config.rpc === 'string' ? createEvmRpc(config.rpc) : config.rpc;
  const schemas = structuredResourceSchemas(config.resources, config.structs);
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;
  function keyTypes(resource: string, key: readonly ScalarValue[]) {
    const schema = schemas.find((entry) => entry.name === resource);
    if (!schema) throw new Error(`Unknown EVM resource: ${resource}`);
    const types = schema.keys?.map(([, type]) => type) ?? [];
    if (key.length !== types.length) throw new Error(`Unexpected key for EVM resource ${resource}`);
    return { schema, types };
  }
  const scope = (address: string): Deployment =>
    normalizeDeployment({ chain: 'evm', chainId: config.chainId, address });

  async function ensureChain() {
    if (BigInt(await rpc<string>('eth_chainId')) !== BigInt(config.chainId)) {
      throw new Error(`EVM RPC does not serve chain ${config.chainId}`);
    }
  }

  async function send(data: string, to?: string, value?: bigint): Promise<Receipt> {
    if (!config.signer) throw new Error('A signer is required to send an EVM transaction');
    if (!/^0x(?:[0-9a-f]{2})+$/i.test(data)) throw new Error('Invalid EVM transaction bytecode');
    if (value !== undefined && (value < 0n || value >= 1n << 256n))
      throw new Error('Invalid EVM transaction value');
    await ensureChain();
    const hash = await config.signer.sendTransaction({
      from: normalizeAddress('evm', config.signer.address),
      ...(to ? { to } : {}),
      data,
      ...(value === undefined ? {} : { value: quantity(value) }),
      chainId: quantity(BigInt(config.chainId))
    });
    for (let attempt = 0; attempt < 120; attempt++) {
      const receipt = await rpc<Receipt | null>('eth_getTransactionReceipt', [hash]);
      if (receipt) {
        if (receipt.status !== '0x1') throw new Error(`EVM transaction reverted: ${hash}`);
        return receipt;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Timed out waiting for EVM transaction ${hash}`);
  }

  return {
    async deploy(bytecode: string) {
      const receipt = await send(bytecode);
      if (!receipt.contractAddress)
        throw new Error('EVM deployment receipt has no contract address');
      return {
        deployment: scope(receipt.contractAddress),
        block: BigInt(receipt.blockNumber),
        transaction: receipt.transactionHash
      };
    },
    contract(address: string) {
      const deployment = scope(address);
      return {
        deployment,
        write(method: Method, options?: { value: bigint }) {
          return send(
            encodeStructuredCall(method.name, method.inputs ?? [], method.args ?? []),
            deployment.address,
            options?.value
          );
        },
        async readResource(resource: string, owner?: string, key: readonly ScalarValue[] = []) {
          const { schema, types } = keyTypes(resource, key);
          if (schema.global === !!owner)
            throw new Error(`Unexpected owner for EVM resource ${resource}`);
          await ensureChain();
          const data = encodeCall(
            'get_' + resource,
            [...(owner ? ['address' as const] : []), ...types],
            [...(owner ? [owner] : []), ...key]
          );
          const result = await rpc<string>('eth_call', [
            { to: deployment.address, data },
            'latest'
          ]);
          const [record] = decodePayload(result, [
            { fields: [['present', 'bool'], ...schema.fields] }
          ]) as [RecordValue];
          const { present, ...fields } = record;
          return present ? fields : null;
        },
        query(resource: string, owner?: string, key?: readonly ScalarValue[]) {
          if (!index) throw new Error('An index URL is required to query indexed records');
          if (key || schemas.some((schema) => schema.name === resource && schema.keys)) {
            const input = key ?? [];
            const { types } = keyTypes(resource, input);
            key = types.length
              ? decodeWords(
                  '0x' + types.map((type, i) => encodeWord(type, input[i])).join(''),
                  types
                )
              : undefined;
          }
          return index.getRecord({ ...deployment, resource, owner, key });
        }
      };
    }
  };
}
