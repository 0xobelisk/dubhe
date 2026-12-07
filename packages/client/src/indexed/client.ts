import {
  normalizeDeployment,
  normalizeAddress,
  encodeRecordKey,
  type Deployment,
  type IndexedRecord,
  type RecordQuery
} from './types';
import type { MultiChainIndex } from '../indexer/store';

export function createIndexClient(endpoint: string, request: typeof fetch = fetch) {
  return {
    async getHistory(
      query: Deployment & { resource: string },
      options?: { limit?: number; before?: string }
    ) {
      const deployment = normalizeDeployment(query);
      const url = new URL('history', endpoint);
      url.search = new URLSearchParams({
        chain: deployment.chain,
        chainId: deployment.chainId,
        address: deployment.address,
        resource: query.resource,
        ...(options?.limit === undefined ? {} : { limit: String(options.limit) }),
        ...(options?.before === undefined ? {} : { before: options.before })
      }).toString();
      const response = await request(url);
      if (!response.ok) throw new Error(`Index history failed: HTTP ${response.status}`);
      return (await response.json()) as ReturnType<MultiChainIndex['getHistory']>;
    },
    async getRecord(query: RecordQuery): Promise<IndexedRecord | null> {
      const deployment = normalizeDeployment(query);
      const url = new URL(endpoint);
      url.search = new URLSearchParams({
        chain: deployment.chain,
        chainId: deployment.chainId,
        address: deployment.address,
        resource: query.resource,
        ...(query.owner !== undefined ? { owner: normalizeAddress(query.chain, query.owner) } : {}),
        ...(query.key !== undefined ? { key: encodeRecordKey(query.key) } : {})
      }).toString();
      const response = await request(url);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Index query failed: HTTP ${response.status}`);
      return (await response.json()) as IndexedRecord;
    }
  };
}
