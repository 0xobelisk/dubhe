import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/dubhe.ts', 'src/package.ts'],
  target: 'esnext',
  format: ['esm'],
  dts: false,
  sourcemap: true,
  clean: true,
  minify: true
});
