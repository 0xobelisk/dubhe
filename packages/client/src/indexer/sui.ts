import { bcs } from '@mysten/sui-v2/bcs';
import type { SuiGrpcClient } from '@mysten/sui-v2/grpc';
import {
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
  type Resources,
  type Scalar
} from '../indexed/types';
import type { EventSource, IndexedEvent } from './store';

const bytes = bcs.vector(bcs.u8());
const header = { app: bcs.string(), owner: bcs.string(), key: bcs.vector(bytes) };
type Header = { app: string; owner: string; key: number[][] };
type EventParser<T extends Header> = { parse(bytes: Uint8Array): T };

const payloads: {
  Dubhe_Store_SetRecord: EventParser<Header & { value: number[][] }>;
  Dubhe_Store_DeleteRecord: EventParser<Header>;
  Dubhe_Store_SetField: EventParser<Header & { field: number[]; value: number[] }>;
  Dubhe_Store_DeleteField: EventParser<Header & { field: number[] }>;
} = {
  Dubhe_Store_SetRecord: bcs.struct('SetRecord', { ...header, value: bcs.vector(bytes) }),
  Dubhe_Store_DeleteRecord: bcs.struct('DeleteRecord', header),
  Dubhe_Store_SetField: bcs.struct('SetField', { ...header, field: bytes, value: bytes }),
  Dubhe_Store_DeleteField: bcs.struct('DeleteField', { ...header, field: bytes })
};
type Kind = keyof typeof payloads;

function parsePayload(kind: Kind, data: Uint8Array) {
  switch (kind) {
    case 'Dubhe_Store_SetRecord':
      return { kind, ...payloads.Dubhe_Store_SetRecord.parse(data) };
    case 'Dubhe_Store_DeleteRecord':
      return { kind, ...payloads.Dubhe_Store_DeleteRecord.parse(data) };
    case 'Dubhe_Store_SetField':
      return { kind, ...payloads.Dubhe_Store_SetField.parse(data) };
    case 'Dubhe_Store_DeleteField':
      return { kind, ...payloads.Dubhe_Store_DeleteField.parse(data) };
  }
}

const numberParsers = {
  u8: bcs.u8(),
  u32: bcs.u32(),
  u64: bcs.u64(),
  u128: bcs.u128(),
  u256: bcs.u256()
};
const utf8 = new TextDecoder('utf-8', { fatal: true });

function decode(type: Scalar, bytes: number[]) {
  const value = Uint8Array.from(bytes);
  if (type === 'bool') return bcs.bool().parse(value);
  if (type === 'address') return normalizeAddress('sui', bcs.Address.parse(value));
  return numberParsers[type].parse(value).toString();
}

export function createSuiSource(config: {
  client: Pick<SuiGrpcClient, 'ledgerService'>;
  chainId: string;
  packageId: string;
  frameworkPackageIds: readonly string[];
  fromCheckpoint: bigint;
  resources: Resources;
  checkpointsPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'sui',
    chainId: config.chainId,
    address: config.packageId
  });
  const frameworks = new Set(config.frameworkPackageIds.map((id) => normalizeAddress('sui', id)));
  const schemas = new Map(
    resourceSchemas(config.resources, true).map((schema) => [schema.name, schema])
  );
  const app = deployment.address.slice(2) + '::dapp_key::DappKey';
  const batch = config.checkpointsPerPoll ?? 10;
  if (
    !frameworks.size ||
    !schemas.size ||
    config.fromCheckpoint < 0n ||
    !Number.isSafeInteger(batch) ||
    batch < 1
  )
    throw new Error('Invalid Sui index source configuration');

  return {
    deployment,
    start: config.fromCheckpoint,
    async poll(cursor) {
      const { response: info } = await config.client.ledgerService.getServiceInfo({});
      if (info.chainId !== deployment.chainId || info.checkpointHeight === undefined) {
        throw new Error('Sui index source RPC chain ID or checkpoint head is invalid');
      }

      const events: IndexedEvent[] = [];
      let sequenceNumber = cursor;
      for (
        ;
        sequenceNumber <= info.checkpointHeight && sequenceNumber < cursor + BigInt(batch);
        sequenceNumber++
      ) {
        const { response } = await config.client.ledgerService.getCheckpoint({
          checkpointId: { oneofKind: 'sequenceNumber', sequenceNumber },
          readMask: { paths: ['sequence_number', 'transactions.digest', 'transactions.events'] }
        });
        const checkpoint = response.checkpoint;
        if (checkpoint?.sequenceNumber !== sequenceNumber)
          throw new Error('Sui returned the wrong checkpoint');

        for (const transaction of checkpoint.transactions) {
          for (const [index, event] of (transaction.events?.events ?? []).entries()) {
            const [pkg, module, name] = event.eventType?.split('::') ?? [];
            if (
              !pkg ||
              module !== 'dubhe_events' ||
              !Object.prototype.hasOwnProperty.call(payloads, name) ||
              !frameworks.has(normalizeAddress('sui', pkg))
            )
              continue;
            const kind = name as Kind;
            if (!event.contents?.value || !transaction.digest)
              throw new Error('Incomplete Sui resource event');
            const payload = parsePayload(kind, event.contents.value);
            if (payload.app !== app && payload.app !== '0x' + app) continue;
            const resource = utf8.decode(Uint8Array.from(payload.key[0]));
            const schema = schemas.get(resource);
            if (!schema) continue;
            if (payload.key.length !== 1 + (schema.keys?.length ?? 0))
              throw new Error(`Sui key count mismatch for ${resource}`);
            const key = schema.keys?.map(([, type], i) => decode(type, payload.key[i + 1]));
            const owner = schema.global ? undefined : normalizeAddress('sui', payload.owner);

            let change: IndexedEvent['change'];
            if (payload.kind === 'Dubhe_Store_SetRecord') {
              const values = payload.value;
              if (values.length !== schema.fields.length)
                throw new Error(`Sui field count mismatch for ${resource}`);
              change = {
                kind: 'set',
                value: Object.fromEntries(
                  schema.fields.map(([field, type], i) => [field, decode(type, values[i])])
                )
              };
            } else if (
              payload.kind === 'Dubhe_Store_SetField' ||
              payload.kind === 'Dubhe_Store_DeleteField'
            ) {
              const field = utf8.decode(Uint8Array.from(payload.field));
              const existing = schema.fields.find(([name]) => name === field);
              if (!existing) throw new Error(`Unexpected Sui field ${resource}.${field}`);
              change = {
                kind: 'field',
                name: field,
                value:
                  payload.kind === 'Dubhe_Store_SetField'
                    ? decode(existing[1], payload.value)
                    : undefined
              };
            } else change = { kind: 'delete' };
            events.push({
              transaction: transaction.digest,
              index,
              height: sequenceNumber,
              owner,
              ...(key && { key }),
              resource,
              change
            });
          }
        }
      }
      return { next: sequenceNumber, events };
    }
  };
}
