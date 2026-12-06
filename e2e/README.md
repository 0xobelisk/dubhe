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
