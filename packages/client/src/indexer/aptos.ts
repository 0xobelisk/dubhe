import type { AptosInteractor } from '@0xobelisk/aptos-client';
import { decodeAptosRecord } from '../aptos/records';
import {
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
  type Resources
} from '../indexed/types';
import type { EventSource, IndexedEvent } from './store';

type AptosLedger = Pick<AptosInteractor, 'getLedgerInfo' | 'getTransactionPage'>;
const maxLedgerVersion = (1n << 64n) - 1n;

export function createAptosSource(config: {
  client: AptosLedger;
  chainId: string;
  address: string;
  fromVersion: bigint;
  resources: Resources;
  transactionsPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'aptos',
    chainId: config.chainId,
    address: config.address
  });
  const schemas = new Map(
    resourceSchemas(config.resources).map((schema) => [`resource_${schema.name}`, schema])
  );
  const limit = config.transactionsPerPoll ?? 64;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    config.fromVersion < 0n ||
    config.fromVersion > maxLedgerVersion
  ) {
    throw new Error('Invalid Aptos index source configuration');
  }

  return {
    deployment,
    start: config.fromVersion,
    async poll(cursor) {
      const head = await config.client.getLedgerInfo();
      if (String(head.chain_id) !== deployment.chainId)
        throw new Error('Aptos index RPC network mismatch');
      if (cursor < BigInt(head.oldest_ledger_version))
        throw new Error('Aptos ledger history is pruned');
      const remaining = BigInt(head.ledger_version) - cursor + 1n;
      if (remaining <= 0n) return { next: cursor, events: [] };
      const size = remaining < BigInt(limit) ? Number(remaining) : limit;
      const { transactions, chainId } = await config.client.getTransactionPage(cursor, size);
      if (chainId !== deployment.chainId)
        throw new Error('Aptos transaction page network mismatch');
      if (transactions.length !== size)
        throw new Error(`Incomplete Aptos ledger page at version ${cursor}`);

      const events: IndexedEvent[] = [];
      for (const [offset, transaction] of transactions.entries()) {
        const height = cursor + BigInt(offset);
        if (!('version' in transaction) || BigInt(transaction.version) !== height) {
          throw new Error(`Unexpected Aptos ledger version at ${height}`);
        }
        if (!transaction.success || !('events' in transaction)) continue;
        for (const [index, event] of transaction.events.entries()) {
          const [address, module, name, ...tail] = event.type.split('::');
          const schema = schemas.get(module);
          if (!schema || name !== 'RecordSet' || tail.length) continue;
          if (normalizeAddress('aptos', address) !== deployment.address) continue;
          const { owner, value } = event.data;
          if (schema.global ? owner !== undefined : typeof owner !== 'string') {
            throw new Error('Invalid Dubhe Aptos event owner');
          }
          events.push({
            transaction: transaction.hash,
            index,
            height,
            resource: schema.name,
            owner: schema.global ? undefined : normalizeAddress('aptos', owner),
            change: { kind: 'set', value: decodeAptosRecord(schema, value) }
          });
        }
      }
      return { next: cursor + BigInt(size), events };
    }
  };
}
