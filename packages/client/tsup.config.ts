import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    'cosmwasm/index': 'src/cosmwasm/index.ts',
    'starknet/index': 'src/starknet/index.ts',
    'ton/index': 'src/ton/index.ts',
    'aptos/index': 'src/aptos/index.ts',
    'stellar/index': 'src/stellar/index.ts',
    'solana/index': 'src/solana/index.ts',
    'near/index': 'src/near/index.ts',
    'sui/index': 'src/sui/index.ts',
    'deployment/index': 'src/deployment/index.ts',
    'evm/index': 'src/evm/index.ts',
    'indexer/index': 'src/indexer/index.ts'
  },
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
  treeshake: true,
  minify: false,
  external: [
    '@0xobelisk/sui-client',
    '@0xobelisk/graphql-client',
    '@0xobelisk/grpc-client',
    '@0xobelisk/ecs'
  ]
});
