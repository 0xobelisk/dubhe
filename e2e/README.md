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

The EVM generator supports user and global resources with unsigned integer, boolean or address fields, including ordered composite keys. Keyed user resources with `transferable: true` also get an internal transfer function. Generation rejects unsupported config features before writing Solidity.

## Sui + EVM Counter with one index

The EVM SDK is available at `@0xobelisk/client/evm`. It deploys compiled EVM bytecode, sends calls through an injected signer, and reads the supported generated resources. Set `indexUrl` to the indexer's `/record` endpoint to query the same records through the index. The Sui SDK exposes `createIndexClient` for the same endpoint.

`@0xobelisk/client/indexer` runs on Node 22.13+ and stores events, materialized records, and cursors in SQLite. Construct a `MultiChainIndex`, register your deployment using `createSuiSource` or `createEvmSource`, call `index.sync(source)` periodically to fetch one bounded page per source, and serve reads using `createIndexServer(index)`. Start each source at its deployment checkpoint or block. Queries specify the chain, chain ID, deployment address, resource and, for user resources, owner. Integer fields are returned as decimal strings on both chains.

The Sui and EVM index sources support both keyed and unkeyed resources using these scalar types. Sui ingestion uses gRPC checkpoints and the configured framework packages. EVM ingestion uses finalized blocks by default and the deployment's event logs. Confirmation-based polling is also available for networks without a finalized block tag. The existing GraphQL and gRPC Sui services remain separate entry points.

To run the dual-chain regression, start a local `sui start --force-regenesis --with-faucet` and a local `anvil` in separate terminals. With Sui CLI and Foundry on PATH, run from the repository root:

```sh
DUBHE_MULTICHAIN_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/multi-chain-counter.test.ts
```

In PowerShell, set `$env:DUBHE_MULTICHAIN_E2E = '1'` before running the `pnpm` command. Defaults are Sui RPC port `9000`, Sui faucet port `9123`, and Anvil port `8545`. Use `DUBHE_SUI_RPC`, `DUBHE_SUI_FAUCET`, and `DUBHE_EVM_RPC` to override them. `DUBHE_SUI_FRAMEWORK_DIR` can point at a local copy of the pinned Sui framework package for an offline dependency build.

## Polkadot Hub and Anvil Counter

Polkadot Hub uses the existing `evm` deployment entry, SDK, and event source.
The Paseo Hub network uses EVM chain ID `420420417` and the
[published Ethereum JSON-RPC endpoint](https://developers.polkadot.com/apps/reference/networks/#ethereum-json-rpc).
Use the Hub's native `finalized` block tag with `createEvmSource` and start
at the block recorded in the deployment manifest.

Start a disposable Anvil node. Fund a disposable Paseo account with test
PAS and set `DUBHE_POLKADOT_KEY_FILE` to a local file containing that
account's hexadecimal EVM private key.

```sh
DUBHE_POLKADOT_E2E=1 DUBHE_POLKADOT_KEY_FILE=/path/to/test-key \
pnpm --filter dubhe-e2e-test test:integration tests/integration/polkadot-hub-counter.test.ts
```

You can also set `DUBHE_POLKADOT_RPC` and `DUBHE_POLKADOT_CHAIN_ID` for a
[local Revive development node](https://developers.polkadot.com/smart-contracts/dev-environments/local-dev-node/).
With no key file, the fixture uses the prefunded account exposed by the
local adapter's dev mode.

The fixture compiles one `u64` Counter and deploys the same bytecode to
both networks. It writes twice on the Hub while the index is closed,
reopens SQLite, and checks that each finalized event is applied once, that
the value above JavaScript's safe integer range is preserved, and that the
Anvil record and cursor remain independent. The test uses an Anvil-only
balance and impersonation override for the local account.

## Guild inventory on Sui, EVM, Aptos, Solana, NEAR and Stellar

Run against the same local Sui RPC/faucet and Anvil setup as the Counter fixture:

```sh
DUBHE_GUILD_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/guild-inventory.test.ts
```

Both contracts are generated from `e2e/guild-inventory.config.ts`. This fixture
uses ASCII equipment names of 1–64 bytes, up to eight ordered `u32` affix IDs,
and a nested `WeaponStats` struct. It updates only `stats.physical.armor` on
one of two weapons that share an item ID across seasons. The test transfers
that weapon while SQLite is closed, verifies replay deduplication, and rebuilds
the same inventory from chain history into a fresh database. Pass the same
`resources` and `structs` to the manifest, SDK and index sources. Record queries
take the ordered key tuple `[season_id, item_id]` in addition to the owner.

Set `DUBHE_GUILD_POLKADOT_RPC` to the loopback Ethereum JSON-RPC endpoint of
a local Revive dev node to include Polkadot Hub in the same run. The fixture
reuses the Solidity artifact, requires two funded dev accounts exposed by the
RPC adapter, and indexes the Hub from finalized blocks.

To run the same fixture on Aptos alone, start the Aptos local node and faucet,
then enable `DUBHE_GUILD_APTOS_E2E=1`:

```sh
DUBHE_GUILD_APTOS_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/guild-inventory.test.ts
```

The generated Aptos package stores keyed records in a publisher-owned Move
table, validates the shared field limits, and emits ordered keyed delete/set
events for transfers. `readResource` and `query` accept the ordered tuple.
`transferResource` sends the generated entry function using the sender SDK.

For Solana Guild, start the local validator and configure the SBF tools as in
the Counter section below. Solana can also run on its own:

```sh
DUBHE_GUILD_SOLANA_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/guild-inventory.test.ts
```

The generated Rust bindings derive one PDA per program, resource, owner and
ordered key tuple. The keyed account stores the full owner and key with a
versioned payload for the bounded name, affixes and nested stats. Set and delete
logs update the same keyed projection as the other chains. The fixture checks
that transfer closes the source PDA and that a transaction whose
second instruction fails rolls back both account changes and produces no index
rows. It also checks restart, duplicate replay and a rebuild from finalized slots.
Enable all three Guild flags to cover Sui, EVM, Aptos and Solana in one SQLite
database.

For NEAR Guild, set the NEAR RPC, finalized receipt feed, signer and Wasm
toolchain variables from the Counter section below:

```sh
DUBHE_GUILD_NEAR_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/guild-inventory.test.ts
```

NEAR stores a Borsh record per resource, account and ordered key. A transfer
removes the sender's record and writes the recipient's record in one receipt.
The test also creates two weapons in separate receipts of one transaction,
reopens SQLite between them, checks both receipt IDs, and replays finalized
history into an empty database.

For Stellar Guild, use the short-TTL local Soroban network from the Stellar
archive section below and enable the Guild flag:

```sh
DUBHE_GUILD_STELLAR_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/guild-inventory.test.ts
```

The fixture archives and restores the exact persistent ledger key for the
selected weapon. Restoration preserves its value and adds no index event.
The test updates its armor after restoration, transfers the weapon, and
compares both on-chain owners against a replay and an empty index rebuild.
Enable the Sui/EVM, Aptos, Solana, NEAR, and Stellar Guild flags together
to exercise the same schema across six deployments.

## Guild Marketplace on Sui and EVM

The Marketplace test uses the Guild weapon schema with two additional tables
for listings and settlements. It runs the native Sui Marketplace and the EVM
fixture with local SUI and ETH, respectively. Start Anvil, and for this test
use a separate Sui localnet with short epochs so the native expiry path can run.

```sh
sui start --force-regenesis --with-faucet --epoch-duration-ms 45000
DUBHE_MARKETPLACE_E2E=1 pnpm --dir e2e test:integration tests/integration/marketplace.test.ts
```

The test checks payment and fees, a two-buyer race, return on cancellation and
expiry, and SQLite restart and rebuild using the chain event stream. The Sui
test retains pages already read from checkpoints so an epoch change on the
localnet does not prevent replay.

## Guild protocol billing

Set `billing: { mode: 'developer_pays' }` in a Dubhe config to generate the
EVM billing methods. Supply the approved treasury address, per-write rate
and per-byte rate to the generated base constructor. Rates use the network's
native gas asset in its smallest unit. The deployer is the sponsor. The SDK
can send value with `write({ name: 'dubheRecharge' }, { value })`. Each charged
write moves credit to pending fees. Anyone can call `dubheSettle` to pay those
fees to the bound treasury, and the sponsor can refund unused credit.

Add the exported `billingResource` as `dubhe_billing` when configuring EVM
reads and the indexer. The billing record shows the latest movement and
running balances. The same shape is used on Aptos, Solana, Stellar and NEAR.
Use `GET /history` with `chain`, `chainId`, the deployment `address` and
`resource=dubhe_billing` to list the movements in reverse indexed order.
The movement kinds are 1 for deposit, 2 for charge, 3 for settlement and
4 for refund. On NEAR, 5 marks a scheduled transfer and 6 a failed transfer
whose accrued fees remain payable. Use the deployment network to interpret
amounts in its native asset.

Sui uses native V2 developer subsidies. The treasury receives SUI at recharge
time and settlement later deducts credit. The Sui event source can expose the
native balance snapshot with `billing: true`. Recharge and write settlement
details use `resource=dubhe_billing_activity`. Sui meters the stored named
field when updating a record. The test updates a standalone four-byte field.

```sh
DUBHE_GUILD_BILLING_E2E=1 pnpm --dir e2e test:integration tests/integration/guild-billing.test.ts
```

The dedicated tests for the other networks use the same node settings as
Guild inventory. Stellar needs short persistent TTL. NEAR needs a funded
test signer and a finalized receipt data feed, including the treasury
transfer and callback receipts. The NEAR billing test reads the full receipt
data for blocks identified by the finalized fixture transactions. Set
`DUBHE_NEAR_BILLING_FULL_FEED=1` to scan the entire intervening block range.

| Environment flag | Integration test |
| --- | --- |
| `DUBHE_SUI_BILLING_E2E=1` | `sui-billing.test.ts` |
| `DUBHE_APTOS_BILLING_E2E=1` | `aptos-billing.test.ts` |
| `DUBHE_SOLANA_BILLING_E2E=1` | `solana-billing.test.ts` |
| `DUBHE_STELLAR_BILLING_E2E=1` | `stellar-billing.test.ts` |
| `DUBHE_NEAR_BILLING_E2E=1` | `near-billing.test.ts` |

The public test supports `DUBHE_GUILD_BILLING_E2E=sepolia` or `base-sepolia`.
Set `DUBHE_BILLING_TESTNET_RPC`, `DUBHE_BILLING_TESTNET_TREASURY` and inject
`DUBHE_BILLING_TESTNET_KEY` from secure local storage for a funded test wallet.
The test checks the network ID before sending a transaction.

## CosmWasm, Starknet and TON Counter

Use the shared `e2e/counter64.config.ts` with `dubhe generate --target cosmwasm`,
`--target starknet`, or `--target ton`. Pass
`--config-path e2e/counter64.config.ts` to each command and run the generated
contract through the target toolchain. These targets accept one owner-scoped
resource containing a single `u64` field named `value`.

- **CosmWasm.** Build the generated crate with a CosmWasm-compatible toolchain.
  When using the verified Rust 1.95.0 recipe below, rebuild the standard library
  as well so it does not bring in Wasm features rejected by `wasmd` v0.54.12.
  Start a local node with a funded `wasm` account. Set
  `DUBHE_COSMWASM_RPC`, `DUBHE_COSMWASM_MNEMONIC_FILE`,
  `DUBHE_COSMWASM_WASM` and `DUBHE_COSMWASM_E2E=1`. Override
  `DUBHE_COSMWASM_GAS_PRICE` if the node uses a denomination other than
  `ustake`. The index matches successful transaction results to their committed blocks.
- **Starknet.** Run `scarb build` in the generated project. Set
  `DUBHE_STARKNET_RPC` to a funded local Starknet Devnet, point
  `DUBHE_STARKNET_SIERRA` and `DUBHE_STARKNET_CASM` at the
  `.contract_class.json` and `.compiled_contract_class.json` artifacts, and set
  `DUBHE_STARKNET_E2E=1`. The index uses receipt event positions and waits for
  L1 acceptance by default. The devnet fixture opts into L2 acceptance.
- **TON.** Set `DUBHE_TON_E2E=1` to compile Tolk and run it in TON Sandbox,
  including a malformed message that bounces. Production callers can inject
  a wallet adapter that waits for the destination transaction. The TON Center
  reader checks masterchain inclusion and resumes the account's transaction history by logical time.

```sh
pnpm --filter dubhe-e2e-test test:integration tests/integration/extra-chain-counter.test.ts
```

From the generated CosmWasm directory:

```sh
rustup component add rust-src --toolchain 1.95.0
RUSTC_BOOTSTRAP=1 \
RUSTFLAGS="-C target-cpu=mvp -C target-feature=-reference-types,-multivalue,-bulk-memory -C link-arg=--compress-relocations" \
cargo +1.95.0 -Zbuild-std=std,panic_abort build --release --target wasm32-unknown-unknown
```

The fixture can enable any combination of the three targets. They share a
deployment manifest and SQLite index. Each live value is compared with a
chain-scoped SDK query over HTTP, and two writes are recovered once after each
index restart.

### TON public testnet

Use a dedicated TON V4R2 testnet wallet with at least 0.25 testnet GRAM.
Set `DUBHE_TON_TESTNET_MNEMONIC_FILE` to a file outside the repository
containing its TON mnemonic, and optionally set `DUBHE_TON_CENTER_API_KEY`
to a testnet TON Center key. Use [TON's testnet faucet instructions](https://docs.ton.org/onboarding/wallet-apps/get-coins)
to fund the public wallet address.

```sh
DUBHE_TON_TESTNET_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/ton-testnet-counter.test.ts
```

The fixture generates the same Counter, broadcasts locally signed wallet messages,
follows each internal message to its finalized contract transaction, and reads one
TON Center history row per request. It reopens the SQLite index after two offline
writes and compares all persisted transaction hashes and LTs against the wallet's
confirmed writes. It logs public transaction identifiers.

## Add Solana to the Counter regression

The same `e2e/counter.config.ts` generates Solana account and event bindings with `dubhe generate --target solana --config-path e2e/counter.config.ts`. The generated Rust crate lives in `e2e/solana/counter`. Its Counter instruction uses the generated bindings to store a record in a program-derived account and emit the new value. Solana supports unkeyed user and global resources with unsigned integer, boolean and address fields. Owner-scoped keyed resources also support bounded ASCII strings, bounded vector<u32> fields, and named structs as shown in the Guild fixture.

Install Agave's Solana CLI and SBF build tools, then start `solana-test-validator` alongside Sui and Anvil. To run all three deployments from the same config:

```sh
DUBHE_MULTICHAIN_E2E=1 DUBHE_SOLANA_E2E=1 pnpm --filter dubhe-e2e-test test:integration tests/integration/multi-chain-counter.test.ts
```

The Solana RPC defaults to `http://127.0.0.1:8899`. Use `DUBHE_SOLANA_RPC` to override it. Set `DUBHE_SOLANA_TOOLS_VERSION=v1.48` to select the tested SBF toolchain, or point `DUBHE_SOLANA_PLATFORM_TOOLS` at an extracted copy of that toolchain. PowerShell users set these variables through `$env:` before running `pnpm`.

If the validator's faucet is unavailable, start it with `--mint <local-keypair-public-key>` and point `DUBHE_SOLANA_FUNDED_KEYPAIR` at the matching local test keypair file.

`@0xobelisk/client/deployment` creates and validates a versioned manifest with the resource schema fingerprint, chain and network, deployment address and transaction, and the first checkpoint, block or slot to index. Use `readDeploymentManifest` and `writeDeploymentManifest` from `@0xobelisk/client/indexer` to load and save it. The fixture reloads the manifest before constructing the three index sources.

`@0xobelisk/client/solana` sends native instructions via an injected signer, reads the program-derived account, and queries the shared index. `createSolanaSource` indexes successful Dubhe logs from finalized slots. Records are scoped by chain, network and deployment. The test writes a different value to each chain, increments only Solana, then verifies the three records and persisted cursors after reopening SQLite.

## NEAR and the four-chain Counter regression

`dubhe generate --target near --config-path e2e/counter.config.ts` emits Borsh storage bindings and NEP-297 events in `e2e/near/counter/src/codegen.rs`. The Counter contract implements its business methods and exposes the generated reader through `dubhe_read`. Install Rust with the `wasm32-unknown-unknown` target to compile the contract.

`@0xobelisk/client/near` uses an injected signer for deployment and writes, and reads state and record queries through `createNearRpc` and the shared index API. For the index, supply a NEAR RPC plus a finalized block feed with receipt execution outcomes, such as NEAR Data. Standard NEAR JSON-RPC supplies and verifies canonical block headers. The receipt feed supplies actual contract logs and their originating transaction hashes. The indexer checks the block hash and emitting account, accepts successful receipts, and atomically commits events and its block cursor. The identity is receipt ID plus log index within a deployment, while records also retain the originating transaction hash.

Start the Sui, Anvil and Solana nodes as above. Prepare a funded NEAR fixture payer with an Ed25519 key in a JSON file containing `accountId` and `privateKey` (PKCS#8 PEM). The payer must be able to create and fund a named subaccount. Use a local NEAR sandbox with a compatible receipt feed or a testnet payer and these public endpoints:

```sh
DUBHE_MULTICHAIN_E2E=1 DUBHE_NEAR_E2E=1 \
DUBHE_NEAR_CHAIN_ID=testnet DUBHE_NEAR_RPC=https://test.rpc.fastnear.com \
DUBHE_NEAR_DATA=https://testnet.neardata.xyz DUBHE_NEAR_SIGNER_FILE=/path/to/payer.json \
pnpm --filter dubhe-e2e-test test:integration tests/integration/multi-chain-counter.test.ts
```

`DUBHE_NEAR_DATA_KEY` can supply a bearer token for the feed. For a local sandbox, use its RPC URL and a local receipt feed instead of the testnet URLs. The fixture creates a fresh NEAR contract account for each run. After the first receipt of a two-receipt transaction has been indexed, the fixture closes SQLite and opens it again before indexing the second receipt. It then forces both blocks to replay and verifies that exactly one row exists for each receipt and that the other three chains' values are unchanged.

## Aptos and the five-chain Counter regression

`dubhe generate --target aptos --config-path e2e/counter.config.ts` writes Move resource, view and module-event bindings to `e2e/aptos/counter/sources/codegen`. The Counter's `inc` entry point calls those bindings. Aptos supports unkeyed user and global resources with unsigned integer, boolean and address fields. Keyed user resources additionally support bounded strings, bounded `vector<u32>`, named structs and optional transfers through the Guild path above.

The shared Aptos adapter at `@0xobelisk/client/aptos` takes the existing `Dubhe` SDK instance from `@0xobelisk/aptos-client`. The fixture compiles the generated Move package with the same `compilePackage` and `getPackageBytesToPublish` helpers used by the Aptos CLI's publish and upgrade commands. The adapter reuses the SDK's signing, publication, view and entry-function methods. The deployment manifest records the publisher address, publication transaction and ledger version.

Start `aptos node run-localnet --no-txn-stream` alongside the other four networks. Use Aptos CLI 9.6.0 for the pinned Move framework in this fixture. Set the NEAR variables from the four-chain setup and run:

```sh
DUBHE_MULTICHAIN_E2E=1 DUBHE_APTOS_E2E=1 \
pnpm --filter dubhe-e2e-test test:integration tests/integration/multi-chain-counter.test.ts
```

The Aptos fullnode and faucet default to `http://127.0.0.1:8080/v1` and `http://127.0.0.1:8081`. Override them with `DUBHE_APTOS_RPC` and `DUBHE_APTOS_FAUCET`. `DUBHE_APTOS_BIN` selects the Aptos CLI executable and `DUBHE_APTOS_FRAMEWORK_DIR` can point to a local checkout of the pinned `aptos-move/framework/aptos-framework` directory.

Use `--epoch-duration-ms 3600000` with `sui start --force-regenesis --with-faucet` to keep the Sui deployment checkpoint available throughout a local five-chain run.

`createAptosSource` reads committed transactions from the deployment's ledger version in bounded pages. It checks the chain ID and contiguous versions before committing events, and filters by the publishing account and generated module event type. The fixture checks the Aptos view and index, verifies that queries against another chain ID, deployment address or owner return empty, and reopens SQLite to verify the persisted result.

## Stellar and the six-chain Counter regression

`dubhe generate --target stellar --config-path e2e/counter.config.ts` generates Soroban persistent storage and events in `e2e/stellar/counter/src/codegen.rs`. The fixture builds the Rust contract with `cargo` and the `wasm32v1-none` target. The shared scalar resource format supports unsigned integers, booleans and Stellar addresses.

`@0xobelisk/client/stellar` uploads Wasm, deploys and calls contracts through an injected signer. It reads persistent records directly from the ledger and restores an archived record by submitting a `RestoreFootprint` transaction for that record's key. The deployment manifest identifies Stellar networks by the SHA-256 hash of the network passphrase and stores the contract ID and deployment ledger. The indexer reads finalized contract events in ledger order and commits each event by its native event ID.

Start the other five networks as above. Set the NEAR fixture variables and point Stellar at either Quickstart's local RPC or the Stellar public testnet:

```sh
DUBHE_MULTICHAIN_E2E=1 DUBHE_STELLAR_E2E=1 \
DUBHE_STELLAR_RPC=https://soroban-testnet.stellar.org \
pnpm --filter dubhe-e2e-test test:integration tests/integration/multi-chain-counter.test.ts
```

For a local Quickstart deployment, set `DUBHE_STELLAR_RPC=http://127.0.0.1:8000/rpc`. The fixture uses the standalone passphrase for loopback URLs. `DUBHE_STELLAR_NETWORK` selects a different passphrase and `DUBHE_STELLAR_FRIENDBOT` overrides the funding URL advertised by RPC.

The archive test uses a fresh local network with a short persistent entry lifetime. The following Quickstart command sets the lifetime to 48 ledgers:

```sh
docker run --rm -p 127.0.0.1:8000:8000 --entrypoint /bin/bash stellar/quickstart:latest -c '
  find /opt/stellar-default/local -name "*core.cfg" \
    -exec sed -i \
      -e "1iTESTING_MINIMUM_PERSISTENT_ENTRY_LIFETIME=48" \
      -e "1iTESTING_SOROBAN_HIGH_LIMIT_OVERRIDE=true" {} +
  exec /start --local --limits default
'
```

```sh
DUBHE_STELLAR_ARCHIVE_E2E=1 \
pnpm --filter dubhe-e2e-test test:integration tests/integration/stellar-archive.test.ts
```

The archive fixture extends the lifetime of the contract and its Wasm while the record's own TTL expires. It checks that the active ledger read returns empty during archival, restores the exact persistent key, and compares the restored ledger value with the existing indexed value. It also verifies that restoration emits no Counter update and that SQLite retains the same value after reopening.
