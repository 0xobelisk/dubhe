import { defineConfig } from '@0xobelisk/sui-common';
import { dubheConfig as inventory } from './guild-inventory.config';

export const marketplaceConfig = defineConfig({
  ...inventory,
  description: 'Guild equipment, listings and marketplace settlements',
  resources: {
    ...inventory.resources,
    market_listing: {
      global: true,
      keys: ['listing_id'],
      fields: {
        listing_id: 'address',
        seller: 'address',
        season: 'u32',
        item: 'u64',
        price: 'u64',
        expires_at: 'u64',
        status: 'u8'
      }
    },
    market_settlement: {
      global: true,
      keys: ['listing_id'],
      fields: {
        listing_id: 'address',
        buyer: 'address',
        seller: 'address',
        price: 'u64',
        seller_amount: 'u64',
        framework_fee: 'u64',
        dapp_fee: 'u64',
        change: 'u64'
      }
    }
  }
});
