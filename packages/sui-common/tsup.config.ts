import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
  target: 'esnext',
  format: ['esm'],
  dts: { resolve: ['@0xobelisk/codegen'] },
  noExternal: ['@0xobelisk/codegen'],
  sourcemap: true,
  clean: true,
  minify: true
});
