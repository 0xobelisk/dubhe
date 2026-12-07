import type { CosmWasmDeployment } from '../deployment';
import { createIndexClient } from '../indexed/client';
import { counterResource, counterValue } from '../indexed/counter';
import { normalizeAddress, normalizeDeployment, type Resources } from '../indexed/types';

interface Transaction {
  transactionHash: string;
  height: number;
}

export interface CosmWasmReader {
  getChainId(): Promise<string>;
  queryContractSmart(address: string, message: Record<string, unknown>): Promise<unknown>;
}

export interface CosmWasmSigner {
  address: string;
  client: {
    upload(sender: string, wasm: Uint8Array, fee: 'auto'): Promise<{ codeId: number }>;
    instantiate(
      sender: string,
      codeId: number,
      message: object,
      label: string,
      fee: 'auto'
    ): Promise<Transaction & { contractAddress: string }>;
    execute(sender: string, address: string, message: object, fee: 'auto'): Promise<Transaction>;
  };
}

export function createClient(config: {
  reader: CosmWasmReader;
  chainId: string;
  resources: Resources;
  signer?: CosmWasmSigner;
  indexUrl?: string;
}) {
  const resource = counterResource(config.resources);
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;
  async function ensureChain() {
    if ((await config.reader.getChainId()) !== config.chainId)
      throw new Error('CosmWasm network mismatch');
  }
  function scope(address: string) {
    return normalizeDeployment({ chain: 'cosmwasm', chainId: config.chainId, address });
  }
  function signer() {
    if (!config.signer) throw new Error('A CosmWasm signer is required');
    return config.signer;
  }
  return {
    async deploy(wasm: Uint8Array, label: string): Promise<CosmWasmDeployment> {
      await ensureChain();
      const { address, client } = signer();
      const { codeId } = await client.upload(address, wasm, 'auto');
      const result = await client.instantiate(address, codeId, {}, label, 'auto');
      return {
        ...scope(result.contractAddress),
        chain: 'cosmwasm',
        startHeight: result.height.toString(),
        transaction: result.transactionHash
      };
    },
    contract(address: string) {
      const deployment = scope(address);
      return {
        async write(value: bigint) {
          await ensureChain();
          const { address: owner, client } = signer();
          return client.execute(
            owner,
            deployment.address,
            { set_value: counterValue(value) },
            'auto'
          );
        },
        async read(owner: string) {
          await ensureChain();
          const record = await config.reader.queryContractSmart(deployment.address, {
            get_value: { owner: normalizeAddress('cosmwasm', owner) }
          });
          if (record === null) return null;
          return counterValue((record as { value?: unknown })?.value);
        },
        query(owner: string) {
          if (!index) throw new Error('An index URL is required to query CosmWasm records');
          return index.getRecord({ ...deployment, resource, owner });
        }
      };
    }
  };
}

export { createJsonRpc as createCosmWasmRpc } from '../indexed/rpc';
