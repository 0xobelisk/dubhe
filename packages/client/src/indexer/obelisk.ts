import {
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
  type Resources
} from '../indexed/types';
import { obeliskU64, type ObeliskRpc } from '../obelisk';
import type { EventSource, IndexedEvent } from './store';

interface FinalizedPage {
  chainId: string;
  nextHeight: string;
  events: {
    height: string;
    transaction: string;
    index: number;
    address: string;
    owner: string;
    resource: string;
    value: string;
  }[];
}

export function createObeliskSource(config: {
  rpc: ObeliskRpc;
  chainId: string;
  address: string;
  fromHeight: bigint;
  resources: Resources;
  blocksPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'obelisk',
    chainId: config.chainId,
    address: config.address
  });
  const [schema, ...others] = resourceSchemas(config.resources);
  if (
    schema?.name !== 'counter' ||
    schema.global ||
    others.length ||
    schema.fields.length !== 1 ||
    schema.fields[0][0] !== 'value' ||
    schema.fields[0][1] !== 'u64'
  ) {
    throw new Error('Obelisk PoC requires the owner-scoped Counter u64 schema');
  }
  const limit = config.blocksPerPoll ?? 32;
  if (
    obeliskU64(config.fromHeight.toString()) < 1n ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 128
  ) {
    throw new Error('Invalid Obelisk index range');
  }
  return {
    deployment,
    start: config.fromHeight,
    async poll(cursor) {
      const page = await config.rpc.call<FinalizedPage>('dubhe_getFinalizedEvents', [
        cursor.toString(),
        limit
      ]);
      if (page.chainId !== deployment.chainId)
        throw new Error('Obelisk index RPC network mismatch');
      const next = obeliskU64(page.nextHeight);
      if (next < cursor || next > cursor + BigInt(limit) || !Array.isArray(page.events)) {
        throw new Error('Invalid Obelisk event page');
      }
      let previous = cursor;
      const seen = new Set<string>();
      const events: IndexedEvent[] = [];
      for (const row of page.events) {
        const height = obeliskU64(row.height);
        const id = `${row.transaction}:${row.index}`;
        if (
          height < previous ||
          height >= next ||
          !/^[0-9a-f]{64}$/.test(row.transaction) ||
          !Number.isSafeInteger(row.index) ||
          row.index < 0 ||
          seen.has(id)
        ) {
          throw new Error('Invalid Obelisk event identity or ordering');
        }
        previous = height;
        seen.add(id);
        if (normalizeAddress('obelisk', row.address) !== deployment.address) continue;
        if (row.resource !== schema.name) throw new Error('Unexpected Obelisk resource');
        events.push({
          transaction: row.transaction,
          index: row.index,
          height,
          resource: schema.name,
          owner: normalizeAddress('obelisk', row.owner),
          change: { kind: 'set', value: { value: obeliskU64(row.value).toString() } }
        });
      }
      return { next, events };
    }
  };
}
