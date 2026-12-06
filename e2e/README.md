# Dubhe end-to-end tests

## EVM Counter

From the repository root after building the workspace packages:

```sh
node packages/sui-cli/dist/dubhe.js generate --target evm --config-path e2e/counter.config.ts
forge test --root e2e/evm/counter
```

The generator writes Solidity storage and events to `evm/<name>/src/codegen` beside the config. The Counter's `inc` operation lives in `e2e/evm/counter/src/Counter.sol` and uses those bindings to update the caller's resource.

To deploy to a local Anvil node, start `anvil` in a separate terminal and use one of the unlocked addresses it prints:

```sh
forge create --root e2e/evm/counter src/Counter.sol:Counter \
  --rpc-url http://127.0.0.1:8545 --unlocked --from <anvil-account-address> --broadcast
```

The EVM generator supports unkeyed user and global resources with unsigned integer, boolean or address fields. Generation rejects other config features before writing Solidity.

## Sui + EVM Counter with one index

The EVM SDK is available at `@0xobelisk/client/evm`. It deploys compiled EVM bytecode, sends calls through an injected signer, and reads the supported generated resources. Set `indexUrl` to the indexer's `/record` endpoint to query the same records through the index. The Sui SDK exposes `createIndexClient` for the same endpoint.

`@0xobelisk/client/indexer` runs on Node 22.13+ and stores events, materialized records, and cursors in SQLite. Construct a `MultiChainIndex`, register your deployment using `createSuiSource` or `createEvmSource`, call `index.sync(source)` periodically to fetch one bounded page per source, and serve reads using `createIndexServer(index)`. Start each source at its deployment checkpoint or block. Queries specify the chain, chain ID, deployment address, resource and, for user resources, owner. Integer fields are returned as decimal strings on both chains.

The indexer supports unkeyed user and global resources with the scalar types supported by the EVM generator. Sui ingestion uses gRPC checkpoints and the configured framework packages. EVM ingestion uses finalized blocks by default and the deployment's event logs. Confirmation-based polling is also available for networks without a finalized block tag. The existing GraphQL and gRPC Sui services remain separate entry points.

To run the dual-chain regression, start a local `sui start --force-regenesis --with-faucet` and a local `anvil` in separate terminals. With Sui CLI and Foundry on PATH, run from the repository root:

```sh
DUBHE_MULTICHAIN_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/multi-chain-counter.test.ts
```

In PowerShell, set `$env:DUBHE_MULTICHAIN_E2E = '1'` before running the `pnpm` command. Defaults are Sui RPC port `9000`, Sui faucet port `9123`, and Anvil port `8545`. Use `DUBHE_SUI_RPC`, `DUBHE_SUI_FAUCET`, and `DUBHE_EVM_RPC` to override them. `DUBHE_SUI_FRAMEWORK_DIR` can point at a local copy of the pinned Sui framework package for an offline dependency build.

## Add Solana to the Counter regression

The same `e2e/counter.config.ts` generates Solana account and event bindings with `dubhe generate --target solana --config-path e2e/counter.config.ts`. The generated Rust crate lives in `e2e/solana/counter`. Its Counter instruction uses the generated bindings to store a record in a program-derived account and emit the new value. Solana supports unkeyed user and global resources with unsigned integer, boolean and address fields.

Install Agave's Solana CLI and SBF build tools, then start `solana-test-validator` alongside Sui and Anvil. To run all three deployments from the same config:

```sh
DUBHE_MULTICHAIN_E2E=1 DUBHE_SOLANA_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/multi-chain-counter.test.ts
```

The Solana RPC defaults to `http://127.0.0.1:8899`. Use `DUBHE_SOLANA_RPC` to override it. Set `DUBHE_SOLANA_TOOLS_VERSION=v1.48` to select the tested SBF toolchain, or point `DUBHE_SOLANA_PLATFORM_TOOLS` at an extracted copy of that toolchain. PowerShell users set these variables through `$env:` before running `pnpm`.

If the validator's faucet is unavailable, start it with `--mint <local-keypair-public-key>` and point `DUBHE_SOLANA_FUNDED_KEYPAIR` at the matching local test keypair file.

`@0xobelisk/client/deployment` creates and validates a versioned manifest with the resource schema fingerprint, chain and network, deployment address and transaction, and the first checkpoint, block or slot to index. Use `readDeploymentManifest` and `writeDeploymentManifest` from `@0xobelisk/client/indexer` to load and save it. The fixture reloads the manifest before constructing the three index sources.

`@0xobelisk/client/solana` sends native instructions via an injected signer, reads the program-derived account, and queries the shared index. `createSolanaSource` indexes successful Dubhe logs from finalized slots. Records are scoped by chain, network and deployment. The test writes a different value to each chain, increments only Solana, then verifies the three records and persisted cursors after reopening SQLite.
