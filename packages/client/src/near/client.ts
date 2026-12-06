import { Buffer } from 'buffer';
import { createIndexClient } from '../indexed/client';
import {
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
  type Resources
} from '../indexed/types';
import { decodeNearRecord } from './records';
import { outcomeSucceeded, type NearRpc, type NearTransactionOutcome } from './rpc';

export type NearAction =
  | { type: 'deployContract'; code: Uint8Array }
  | {
      type: 'functionCall';
      method: string;
      args: Record<string, unknown>;
      gas: bigint;
      deposit: bigint;
    };

export interface NearSigner {
  accountId: string;
  signTransaction(request: {
    receiverId: string;
    actions: readonly NearAction[];
    rpc: NearRpc;
  }): Promise<Uint8Array>;
}

export function createClient(config: {
  rpc: NearRpc;
  chainId: string;
  resources: Resources;
  signer?: NearSigner;
  indexUrl?: string;
}) {
  const { rpc } = config;
  const schemas = new Map(resourceSchemas(config.resources).map((schema) => [schema.name, schema]));
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;

  async function ensureChain() {
    const status = await rpc.call<{ chain_id: string }>('status', []);
    if (status.chain_id !== config.chainId)
      throw new Error('NEAR RPC network does not match deployment');
  }

  async function submit(receiverId: string, actions: readonly NearAction[]) {
    if (!config.signer) throw new Error('A signer is required for NEAR transactions');
    await ensureChain();
    const signed = await config.signer.signTransaction({ receiverId, actions, rpc });
    const receipt = await rpc.call<NearTransactionOutcome>('send_tx', {
      signed_tx_base64: Buffer.from(signed).toString('base64'),
      wait_until: 'FINAL'
    });
    if (!outcomeSucceeded(receipt.status))
      throw new Error(`NEAR transaction failed: ${receipt.transaction.hash}`);
    return receipt;
  }

  return {
    async deploy(code: Uint8Array) {
      if (!config.signer) throw new Error('An account signer is required for NEAR deployment');
      return submit(normalizeAddress('near', config.signer.accountId), [
        { type: 'deployContract', code }
      ]);
    },
    contract(address: string) {
      const deployment = normalizeDeployment({ chain: 'near', chainId: config.chainId, address });
      return {
        deployment,
        async write(options: {
          method: string;
          args?: Record<string, unknown>;
          gas?: bigint;
          deposit?: bigint;
        }) {
          return submit(deployment.address, [
            {
              type: 'functionCall',
              method: options.method,
              args: options.args ?? {},
              gas: options.gas ?? 50_000_000_000_000n,
              deposit: options.deposit ?? 0n
            }
          ]);
        },
        async readResource(resource: string, owner?: string) {
          const schema = schemas.get(resource);
          if (!schema) throw new Error(`Unknown NEAR resource: ${resource}`);
          if (schema.global === (owner !== undefined))
            throw new Error('Invalid owner for NEAR resource');
          const args = {
            resource,
            owner: owner === undefined ? null : normalizeAddress('near', owner)
          };
          await ensureChain();
          const response = await rpc.call<{ result: number[] }>('query', {
            request_type: 'call_function',
            finality: 'final',
            account_id: deployment.address,
            method_name: 'dubhe_read',
            args_base64: Buffer.from(JSON.stringify(args)).toString('base64')
          });
          const value: unknown = JSON.parse(Buffer.from(response.result).toString('utf8'));
          return value === null ? null : decodeNearRecord(schema, value);
        },
        query(resource: string, owner?: string) {
          if (!index) throw new Error('An index URL is required to query indexed records');
          return index.getRecord({ ...deployment, resource, owner });
        }
      };
    }
  };
}
