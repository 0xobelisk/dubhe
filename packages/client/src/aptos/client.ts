import type { Dubhe } from '@0xobelisk/aptos-client';
import { createIndexClient } from '../indexed/client';
import {
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
  type Resources
} from '../indexed/types';
import { decodeAptosRecord } from './records';

type Sdk = Pick<
  Dubhe,
  | 'client'
  | 'getAddress'
  | 'publishPackageTransaction'
  | 'signAndSubmitTransaction'
  | 'waitForTransaction'
  | 'moveCall'
  | 'viewFunction'
>;

export function createClient(config: {
  sdk: Sdk;
  chainId: string;
  resources: Resources;
  indexUrl?: string;
}) {
  const { sdk } = config;
  const schemas = new Map(resourceSchemas(config.resources).map((schema) => [schema.name, schema]));
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;

  async function ensureChain() {
    const { chain_id } = await sdk.client().getLedgerInfo();
    if (String(chain_id) !== config.chainId)
      throw new Error('Aptos RPC network does not match deployment');
  }

  async function committed(hash: string) {
    const transaction = await sdk.waitForTransaction(hash, {
      checkSuccess: true,
      waitForIndexer: false
    });
    if (!transaction.success) throw new Error(`Aptos transaction failed: ${hash}`);
    return { transaction: transaction.hash, version: BigInt(transaction.version) };
  }

  return {
    async deploy(metadataBytes: string | Uint8Array, bytecode: (string | Uint8Array)[]) {
      await ensureChain();
      const sender = sdk.getAddress();
      const transaction = await sdk.publishPackageTransaction(sender, metadataBytes, bytecode);
      const submitted = await sdk.signAndSubmitTransaction(transaction);
      return {
        address: normalizeAddress('aptos', sender.toString()),
        ...(await committed(submitted.hash))
      };
    },
    contract(address: string) {
      const deployment = normalizeDeployment({ chain: 'aptos', chainId: config.chainId, address });
      return {
        deployment,
        async write({
          module,
          method,
          args = []
        }: {
          module: string;
          method: string;
          args?: Parameters<Sdk['moveCall']>[0]['params'];
        }) {
          await ensureChain();
          const submitted = await sdk.moveCall({
            sender: sdk.getAddress(),
            contractAddress: deployment.address,
            moduleName: module,
            funcName: method,
            params: args
          });
          return committed(submitted.hash);
        },
        async readResource(resource: string, owner?: string) {
          const schema = schemas.get(resource);
          if (!schema) throw new Error(`Unknown Aptos resource: ${resource}`);
          if (schema.global === (owner !== undefined))
            throw new Error('Invalid owner for Aptos resource');
          await ensureChain();
          const [records] = await sdk.viewFunction({
            contractAddress: deployment.address,
            moduleName: `resource_${resource}`,
            funcName: 'read',
            params: owner === undefined ? [] : [normalizeAddress('aptos', owner)]
          });
          if (!Array.isArray(records) || records.length > 1)
            throw new Error('Invalid Aptos record view');
          return records.length ? decodeAptosRecord(schema, records[0]) : null;
        },
        query(resource: string, owner?: string) {
          if (!index) throw new Error('An index URL is required to query indexed records');
          return index.getRecord({ ...deployment, resource, owner });
        }
      };
    }
  };
}
