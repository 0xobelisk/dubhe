import type { StarknetDeployment } from '../deployment';
import { createIndexClient } from '../indexed/client';
import { counterResource, counterValue, u64 } from '../indexed/counter';
import type { RpcRequest } from '../indexed/rpc';
import { normalizeAddress, normalizeDeployment, type Resources } from '../indexed/types';
import { starknetSelector } from './selector';

export function starknetChainId(id: string) {
  if (!/^0x[0-9a-f]{1,63}$/i.test(id) || BigInt(id) === 0n)
    throw new Error('Invalid Starknet chain ID');
  return '0x' + BigInt(id).toString(16);
}

export interface StarknetSigner {
  deploy(): Promise<{ address: string; transaction: string }>;
  invoke(address: string, entrypoint: string, calldata: string[]): Promise<string>;
}

export function createClient(config: {
  rpc: RpcRequest;
  chainId: string;
  resources: Resources;
  signer?: StarknetSigner;
  indexUrl?: string;
}) {
  const chainId = starknetChainId(config.chainId);
  const resource = counterResource(config.resources);
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;
  const scope = (address: string) => normalizeDeployment({ chain: 'starknet', chainId, address });
  async function ensureChain() {
    if (starknetChainId(await config.rpc<string>('starknet_chainId')) !== chainId) {
      throw new Error('Starknet network mismatch');
    }
  }
  function signer() {
    if (!config.signer) throw new Error('A Starknet account signer is required');
    return config.signer;
  }
  async function receipt(transaction: string) {
    for (let tries = 0; tries < 120; tries++) {
      const result = await config
        .rpc<{
          block_number?: number;
          execution_status: string;
        }>('starknet_getTransactionReceipt', { transaction_hash: transaction })
        .catch((error: Error) => {
          if (/transaction hash not found/i.test(error.message)) return undefined;
          throw error;
        });
      if (result?.block_number !== undefined) {
        if (result.execution_status !== 'SUCCEEDED')
          throw new Error(`Starknet transaction failed: ${transaction}`);
        return { transaction, height: BigInt(result.block_number) };
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Timed out waiting for Starknet transaction ${transaction}`);
  }
  return {
    async deploy(): Promise<StarknetDeployment> {
      await ensureChain();
      const { address, transaction } = await signer().deploy();
      const { height } = await receipt(transaction);
      return { ...scope(address), chain: 'starknet', transaction, startHeight: height.toString() };
    },
    contract(address: string) {
      const deployment = scope(address);
      return {
        async write(value: bigint) {
          await ensureChain();
          return receipt(
            await signer().invoke(deployment.address, 'set_value', [u64(value).toString()])
          );
        },
        async read(owner: string) {
          await ensureChain();
          const result = await config.rpc<string[]>('starknet_call', {
            request: {
              contract_address: deployment.address,
              entry_point_selector: starknetSelector('get_value'),
              calldata: [normalizeAddress('starknet', owner)]
            },
            block_id: 'latest'
          });
          if (result.length !== 2 || (BigInt(result[0]) !== 0n && BigInt(result[0]) !== 1n)) {
            throw new Error('Invalid Starknet getter result');
          }
          return BigInt(result[0]) === 1n ? counterValue(BigInt(result[1])) : null;
        },
        query(owner: string) {
          if (!index) throw new Error('An index URL is required to query Starknet records');
          return index.getRecord({ ...deployment, resource, owner });
        }
      };
    }
  };
}

export { createJsonRpc as createStarknetRpc } from '../indexed/rpc';
