import type { Dubhe } from '@0xobelisk/aptos-client';
import { createIndexClient } from '../indexed/client';
import {
  normalizeAddress,
  normalizeDeployment,
  structuredResourceSchemas,
  type Resources,
  type ScalarValue,
  type Structs
} from '../indexed/types';
import { aptosKeyArgs, decodeAptosRecord, normalizeAptosKey } from './records';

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
  structs?: Structs;
  indexUrl?: string;
}) {
  const { sdk } = config;
  const schemas = new Map(
    structuredResourceSchemas(config.resources, config.structs).map((schema) => [
      schema.name,
      schema
    ])
  );
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;

  async function ensureChain() {
    const { chain_id } = await sdk.client().getLedgerInfo();
    if (String(chain_id) !== config.chainId)
      throw new Error('Aptos RPC network does not match deployment');
  }

  async function committed(hash: string) {
    const transaction = await sdk.waitForTransaction(hash, {
      checkSuccess: false,
      waitForIndexer: false
    });
    if (!transaction.success)
      throw new Error(`Aptos transaction failed: ${hash}: ${transaction.vm_status}`);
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
      async function write({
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
      }
      return {
        deployment,
        write,
        async transferResource(
          resource: string,
          recipient: string,
          input: readonly (ScalarValue | bigint)[]
        ) {
          const schema = schemas.get(resource);
          const definition = config.resources[resource];
          if (
            !schema?.keys ||
            !definition ||
            typeof definition === 'string' ||
            !definition.transferable
          )
            throw new Error(`Aptos resource cannot be transferred: ${resource}`);
          const key = normalizeAptosKey(schema, input);
          return write({
            module: `resource_${resource}`,
            method: 'transfer',
            args: [normalizeAddress('aptos', recipient), ...aptosKeyArgs(schema, key)]
          });
        },
        async readResource(
          resource: string,
          owner?: string,
          input?: readonly (ScalarValue | bigint)[]
        ) {
          const schema = schemas.get(resource);
          if (!schema) throw new Error(`Unknown Aptos resource: ${resource}`);
          if (schema.global === (owner !== undefined))
            throw new Error('Invalid owner for Aptos resource');
          const key = normalizeAptosKey(schema, input);
          await ensureChain();
          const [records] = await sdk.viewFunction({
            contractAddress: deployment.address,
            moduleName: `resource_${resource}`,
            funcName: 'read',
            params: [
              ...(owner === undefined ? [] : [normalizeAddress('aptos', owner)]),
              ...aptosKeyArgs(schema, key)
            ]
          });
          if (!Array.isArray(records) || records.length > 1)
            throw new Error('Invalid Aptos record view');
          return records.length ? decodeAptosRecord(schema, records[0]) : null;
        },
        query(resource: string, owner?: string, input?: readonly (ScalarValue | bigint)[]) {
          if (!index) throw new Error('An index URL is required to query indexed records');
          const schema = schemas.get(resource);
          if (!schema?.keys) {
            if (input?.length) throw new Error(`Aptos resource does not have keys: ${resource}`);
            return index.getRecord({ ...deployment, resource, owner });
          }
          if (owner === undefined) throw new Error('Aptos keyed resource requires its owner');
          const key = normalizeAptosKey(schema, input);
          return index.getRecord({ ...deployment, resource, owner, key });
        }
      };
    }
  };
}
