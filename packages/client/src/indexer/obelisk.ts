import { bcs } from '@mysten/sui-v2/bcs';
import { hexToBytes } from '@noble/hashes/utils';
import {
  normalizeAddress,
  normalizeDeployment,
  resourceSchemas,
  type RecordValue,
  type Resources,
  type Scalar
} from '../indexed/types';
import { obeliskU64, type ObeliskRpc } from '../obelisk';
import type { EventSource, IndexedEvent } from './store';

interface LegacyCounterEventRow {
  height: string;
  transaction: string;
  index: number;
  address: string;
  owner: string;
  resource: string;
  value: string;
}

interface DecodedDubheRecordRow {
  kind: 'set' | 'delete';
  dapp_key: string;
  account: string;
  key_hex: string[];
  key_utf8: (string | null)[];
  value_hex: string[];
}

interface MoveFinalizedEventRow {
  height: string;
  transaction: string;
  index: number;
  sender?: string;
  package_id?: string;
  module?: string;
  event_type?: string;
  bcs_hex?: string;
  dubhe_record?: DecodedDubheRecordRow | null;
}

interface FinalizedPage {
  chainId?: string;
  chain_id?: string;
  nextHeight?: string;
  next_height?: string;
  events: (LegacyCounterEventRow & MoveFinalizedEventRow)[];
}

const numberParsers = {
  u8: bcs.u8(),
  u32: bcs.u32(),
  u64: bcs.u64(),
  u128: bcs.u128(),
  u256: bcs.u256()
};

function decodeScalarHex(type: Scalar, hex: string): RecordValue[string] {
  const bytes = hexToBytes(hex.replace(/^0x/i, ''));
  if (type === 'bool') return bcs.bool().parse(bytes);
  if (type === 'address') return normalizeAddress('obelisk', bcs.Address.parse(bytes));
  return numberParsers[type].parse(bytes).toString();
}

export function createObeliskSource(config: {
  rpc: ObeliskRpc;
  chainId: string;
  address: string;
  fromHeight: bigint;
  resources: Resources;
  blocksPerPoll?: number;
  onMoveEvent?: (event: MoveFinalizedEventRow) => void;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'obelisk',
    chainId: config.chainId,
    address: config.address
  });
  const schemas = new Map(resourceSchemas(config.resources).map((schema) => [schema.name, schema]));
  if (!schemas.size) {
    throw new Error('Obelisk index source requires at least one resource schema');
  }
  const expectedApp = `${deployment.address.slice(2)}::dapp_key::DappKey`;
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
      const pageChainId = page.chainId ?? page.chain_id;
      const pageNextHeight = page.nextHeight ?? page.next_height ?? '';
      if (pageChainId !== deployment.chainId)
        throw new Error('Obelisk index RPC network mismatch');
      const next = obeliskU64(pageNextHeight);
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

        if (config.onMoveEvent && row.event_type) {
          config.onMoveEvent(row);
        }

        // 1. Generic Dubhe v2.0.0 Move worker event (`Dubhe_Store_SetRecord` / `Dubhe_Store_DeleteRecord`)
        if (row.dubhe_record) {
          const rec = row.dubhe_record;
          const normalizedApp = rec.dapp_key.toLowerCase().replace(/^0x/, '');
          if (normalizedApp !== expectedApp.toLowerCase()) continue;
          const resourceName = rec.key_utf8?.[0];
          if (!resourceName) continue;
          const schema = schemas.get(resourceName);
          if (!schema) continue;
          const owner = schema.global
            ? undefined
            : rec.account && /^[0-9a-fA-Fx]+$/.test(rec.account)
              ? normalizeAddress('obelisk', rec.account)
              : undefined;
          if (rec.kind === 'delete') {
            events.push({
              transaction: row.transaction,
              index: row.index,
              height,
              resource: schema.name,
              owner,
              change: { kind: 'delete' }
            });
            continue;
          }
          if (rec.value_hex.length < schema.fields.length) continue;
          const value: RecordValue = {};
          for (let i = 0; i < schema.fields.length; i += 1) {
            const [fieldName, fieldType] = schema.fields[i];
            value[fieldName] = decodeScalarHex(fieldType, rec.value_hex[i]);
          }
          events.push({
            transaction: row.transaction,
            index: row.index,
            height,
            resource: schema.name,
            owner,
            change: { kind: 'set', value }
          });
          continue;
        }

        // 2. Legacy Counter-only event format (backward compatibility)
        if (typeof row.address === 'string' && typeof row.resource === 'string') {
          if (normalizeAddress('obelisk', row.address) !== deployment.address) continue;
          const schema = schemas.get(row.resource);
          if (!schema) throw new Error('Unexpected Obelisk resource');
          events.push({
            transaction: row.transaction,
            index: row.index,
            height,
            resource: schema.name,
            owner: normalizeAddress('obelisk', row.owner),
            change: { kind: 'set', value: { value: obeliskU64(row.value).toString() } }
          });
        }
      }
      return { next, events };
    }
  };
}
