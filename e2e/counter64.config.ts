import { defineConfig } from '@0xobelisk/sui-common';

export const dubheConfig = defineConfig({
  name: 'counter64',
  description: 'Shared unsigned 64-bit Counter',
  resources: { value: { fields: { value: 'u64' } } }
});
