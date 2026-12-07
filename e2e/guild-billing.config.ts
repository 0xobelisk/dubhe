import { defineConfig } from '@0xobelisk/sui-common';
import { dubheConfig as guild } from './guild-inventory.config';

export const dubheConfig = defineConfig({
  ...guild,
  billing: { mode: 'developer_pays' },
  resources: { ...guild.resources, notice: { global: true, fields: { value: 'u32' } } }
});
