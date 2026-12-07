import { Address, type rpc } from '@stellar/stellar-sdk';
import {
  normalizeDeployment,
  structuredResourceSchemas,
  type Resources,
  type Structs
} from '../indexed/types';
import { stellarChainId } from '../stellar/client';
import { decodeStellarKey, decodeStellarRecord } from '../stellar/records';
import type { EventSource, IndexedEvent } from './store';

export function createStellarSource(config: {
  server: Pick<rpc.Server, 'getNetwork' | 'getHealth' | 'getEvents'>;
  chainId: string;
  address: string;
  fromLedger: bigint;
  resources: Resources;
  structs?: Structs;
  ledgersPerPoll?: number;
  eventsPerPage?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'stellar',
    chainId: config.chainId,
    address: config.address
  });
  const schemas = new Map(
    structuredResourceSchemas(config.resources, config.structs).map((schema) => [
      schema.name,
      schema
    ])
  );
  const span = config.ledgersPerPoll ?? 128;
  const limit = config.eventsPerPage ?? 100;
  if (
    config.fromLedger < 1n ||
    config.fromLedger > 0xffffffffn ||
    !Number.isInteger(span) ||
    span < 1 ||
    span > 1024 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 200
  ) {
    throw new Error('Invalid Stellar index source configuration');
  }
  const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [deployment.address] }];

  function parseEvent(event: rpc.Api.EventResponse): IndexedEvent | undefined {
    if (
      event.type !== 'contract' ||
      event.inSuccessfulContractCall === false ||
      event.contractId?.contractId() !== deployment.address
    )
      return;
    const [namespace, kind, owner, operation, ...tail] = event.topic;
    if (namespace?.type !== 'scvSymbol') return;
    const family = namespace.sym.toString();
    if (family !== 'dubhe' && family !== 'dubhe2') return;
    if (kind?.type !== 'scvSymbol') throw new Error('Missing Dubhe Stellar resource topic');
    const schema = schemas.get(kind.sym.toString());
    if (!schema) return;
    const keyed = family === 'dubhe2';
    if (
      keyed !== Boolean(schema.keys) ||
      tail.length ||
      (schema.global ? owner !== undefined : owner?.type !== 'scvAddress') ||
      (keyed ? operation?.type !== 'scvSymbol' : operation !== undefined)
    ) {
      throw new Error('Invalid Dubhe Stellar event topics');
    }
    const action = operation?.type === 'scvSymbol' ? operation.sym.toString() : undefined;
    let key: ReturnType<typeof decodeStellarKey> | undefined;
    let change: IndexedEvent['change'];
    if (!keyed) {
      change = { kind: 'set', value: decodeStellarRecord(schema, event.value) };
    } else if (action === 'delete') {
      key = decodeStellarKey(schema, event.value);
      change = { kind: 'delete' };
    } else if (action === 'set' && event.value.type === 'scvVec' && event.value.vec?.length === 2) {
      const [keyValue, value] = event.value.vec;
      key = decodeStellarKey(schema, keyValue);
      change = { kind: 'set', value: decodeStellarRecord(schema, value) };
    } else {
      throw new Error('Invalid Dubhe Stellar keyed event');
    }
    if (!event.id || !/^[a-f0-9]{64}$/.test(event.txHash))
      throw new Error('Invalid Stellar event identity');
    return {
      eventId: event.id,
      transaction: event.txHash,
      // The RPC event ID already incorporates the operation and event positions.
      index: 0,
      height: BigInt(event.ledger),
      resource: schema.name,
      owner: owner && Address.fromScVal(owner).toString(),
      ...(key && { key }),
      change
    };
  }

  return {
    deployment,
    start: config.fromLedger,
    async poll(cursor) {
      const [network, health] = await Promise.all([
        config.server.getNetwork(),
        config.server.getHealth()
      ]);
      if (stellarChainId(network.passphrase) !== deployment.chainId) {
        throw new Error('Stellar index RPC network mismatch');
      }
      const start = Number(cursor);
      if (start < health.oldestLedger) throw new Error('Stellar ledger history is pruned');
      if (start > health.latestLedger) return { next: cursor, events: [] };
      const end = Math.min(start + span, health.latestLedger + 1);
      const events: IndexedEvent[] = [];
      const seen = new Set<string>();
      let lastLedger = start;
      let pagingCursor: string | undefined;
      for (;;) {
        const page = await config.server.getEvents(
          pagingCursor
            ? { cursor: pagingCursor, filters, limit }
            : { startLedger: start, endLedger: end, filters, limit }
        );
        if (page.oldestLedger > start)
          throw new Error('Stellar event history expired during pagination');
        if (page.latestLedger < end - 1)
          throw new Error('Stellar event page is behind the indexed range');
        for (const event of page.events) {
          if (event.ledger >= end) return { next: BigInt(end), events };
          if (event.ledger < lastLedger || seen.has(event.id))
            throw new Error('Stellar event cursor did not advance');
          lastLedger = event.ledger;
          seen.add(event.id);
          const decoded = parseEvent(event);
          if (decoded) events.push(decoded);
        }
        if (page.events.length < limit) break;
        if (!page.cursor || page.cursor === pagingCursor)
          throw new Error('Stellar RPC did not provide an advancing cursor');
        pagingCursor = page.cursor;
      }
      return { next: BigInt(end), events };
    }
  };
}
