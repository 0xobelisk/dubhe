import { defineConfig } from '@0xobelisk/sui-common';

export const dubheConfig = defineConfig({
  name: 'guild_inventory',
  description: 'Guild equipment identified by owner, season and item ID',
  structs: {
    PhysicalStats: { armor: 'u32', pierce: 'u32' },
    WeaponStats: { physical: 'PhysicalStats', power: 'u64' }
  },
  resources: {
    weapon: {
      fields: {
        season_id: 'u32',
        item_id: 'u64',
        durability: 'u32',
        rarity: 'u8',
        name: 'String',
        affixes: 'vector<u32>',
        stats: 'WeaponStats'
      },
      keys: ['season_id', 'item_id'],
      limits: { name: { minBytes: 1, maxBytes: 64 }, affixes: { maxItems: 8 } },
      transferable: true
    }
  }
});
