import { defineConfig } from '@0xobelisk/sui-common';

export const dubheConfig = defineConfig({
  name: 'guild_inventory',
  description: 'Guild equipment identified by owner, season and item ID',
  resources: {
    weapon: {
      fields: { season_id: 'u32', item_id: 'u64', durability: 'u32', rarity: 'u8' },
      keys: ['season_id', 'item_id'],
      transferable: true
    }
  }
});
