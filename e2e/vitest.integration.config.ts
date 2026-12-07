import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    // Map @0xobelisk workspace packages to their TypeScript sources so Vite
    // resolves transitive deps (debug, find-up, …) from each package's own
    // node_modules regardless of which directory the import originates from.
    alias: {
      '@0xobelisk/aptos-cli/package': path.resolve(
        __dirname,
        '../packages/aptos-cli/src/package.ts'
      ),
      '@0xobelisk/aptos-client': path.resolve(__dirname, '../packages/aptos-client/src/index.ts'),
      '@0xobelisk/client/aptos': path.resolve(__dirname, '../packages/client/src/aptos/index.ts'),
      '@0xobelisk/client/cosmwasm': path.resolve(
        __dirname,
        '../packages/client/src/cosmwasm/index.ts'
      ),
      '@0xobelisk/client/starknet': path.resolve(
        __dirname,
        '../packages/client/src/starknet/index.ts'
      ),
      '@0xobelisk/client/ton': path.resolve(__dirname, '../packages/client/src/ton/index.ts'),
      '@0xobelisk/client/stellar': path.resolve(
        __dirname,
        '../packages/client/src/stellar/index.ts'
      ),
      '@0xobelisk/client/deployment': path.resolve(
        __dirname,
        '../packages/client/src/deployment/index.ts'
      ),
      '@0xobelisk/client/solana': path.resolve(__dirname, '../packages/client/src/solana/index.ts'),
      '@0xobelisk/client/near': path.resolve(__dirname, '../packages/client/src/near/index.ts'),
      '@0xobelisk/client/evm': path.resolve(__dirname, '../packages/client/src/evm/index.ts'),
      '@0xobelisk/client/indexer': path.resolve(
        __dirname,
        '../packages/client/src/indexer/index.ts'
      ),
      '@0xobelisk/codegen': path.resolve(__dirname, '../packages/codegen/src/index.ts'),
      '@0xobelisk/sui-common': path.resolve(__dirname, '../packages/sui-common/src/index.ts'),
      '@0xobelisk/sui-client': path.resolve(__dirname, '../packages/sui-client/src/index.ts')
    }
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    reporters: ['verbose'],
    // Blockchain operations are slow: build + publish + upgrade each take 5-30s
    testTimeout: 180000,
    hookTimeout: 120000,
    // Disable worker threads so process.chdir() works
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true
      }
    },
    // Run integration tests sequentially to avoid nonce/gas conflicts
    sequence: {
      concurrent: false
    }
  }
});
