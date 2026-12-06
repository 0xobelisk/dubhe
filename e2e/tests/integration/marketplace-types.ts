import type { DeploymentEntry } from '@0xobelisk/client/deployment';
import type { EventSource } from '@0xobelisk/client/indexer';
import type { RecordValue } from '@0xobelisk/client/evm';

export const weapon = {
  durability: '29',
  rarity: '4',
  name: 'Dawnblade',
  affixes: ['91', '7', '91'],
  stats: { physical: { armor: '16', pierce: '23' }, power: '9007199254740997' }
};
export type WeaponKey = readonly [season: number, item: bigint];
export type TradeResult = { ok: boolean; gas: bigint; transaction?: string };

export interface Market {
  deployment: DeploymentEntry;
  source: EventSource;
  seller: string;
  buyers: [string, string];
  treasury: string;
  mint(address: string, key: WeaponKey): Promise<void>;
  list(key: WeaponKey, price: bigint, expiry?: bigint): Promise<string>;
  buy(buyer: string, listing: string, payment: bigint): Promise<TradeResult>;
  compete?(listing: string, payment: bigint): Promise<TradeResult[]>;
  cancel(actor: string, listing: string): Promise<TradeResult>;
  expire(actor: string, listing: string): Promise<TradeResult>;
  deadline(): Promise<bigint>;
  waitForExpiry(deadline: bigint): Promise<void>;
  inventory(address: string, key: WeaponKey): Promise<RecordValue | null>;
  listing(id: string): Promise<RecordValue | null>;
  settlement(id: string): Promise<RecordValue | null>;
  balance(address: string): Promise<bigint>;
  revenue(): Promise<bigint>;
}
