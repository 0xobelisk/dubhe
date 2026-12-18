import { bcs } from '@mysten/sui-v2/bcs';
import { MLDSA65Keypair } from '@mysten/sui-v2/keypairs/mldsa65';
import { bytesToHex } from '@noble/hashes/utils';
import { expect, it } from 'vitest';
import { createDeploymentManifest, getDeployment, parseDeploymentManifest } from '../deployment';
import { createObeliskSource } from '../indexer/obelisk';
import { MultiChainIndex } from '../indexer/store';
import {
  OBELISK_PQ_ALLOWLISTED_MOVE_PREFIX,
  OBELISK_PQ_DEVNET_CHAIN_ID,
  OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN,
  OBELISK_PQ_MLDSA65_SIGNATURE_LEN,
  createObeliskPqClient,
  createObeliskRpc,
  deriveObeliskMlDsa65Address,
  encodeObeliskAllowlistedMoveCommand,
  signObeliskPqTransaction
} from '.';

it('derives ML-DSA-65 address matching @mysten/sui-v2 MLDSA65Keypair.toSuiAddress()', () => {
  const seed = new Uint8Array(32).fill(0x2a);
  const keypair = MLDSA65Keypair.fromSeed(seed);
  const rawPk = keypair.getPublicKey().toRawBytes();
  expect(rawPk.length).toBe(OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN);
  const derived = `0x${bytesToHex(deriveObeliskMlDsa65Address(rawPk))}`;
  expect(derived).toBe(keypair.toSuiAddress());
});

it('encodes AllowlistedMove Publish and Call payloads with DMV1 magic prefix', () => {
  const hashHex = 'ab'.repeat(32);
  const publishBytes = encodeObeliskAllowlistedMoveCommand({
    kind: 'Publish',
    expectedSha256: hashHex
  });
  expect(publishBytes.slice(0, 5)).toEqual(OBELISK_PQ_ALLOWLISTED_MOVE_PREFIX);
  expect(publishBytes[5]).toBe(0);
  expect(bytesToHex(publishBytes.slice(6))).toBe(hashHex);

  const amountArg = bcs.u256().serialize(1000n).toBytes();
  const callBytes = encodeObeliskAllowlistedMoveCommand({
    kind: 'Call',
    module: 'assets_system',
    function: 'mint',
    sharedObjects: ['DappStorage:mut'],
    pureArgs: [bcs.u256().serialize(0n).toBytes(), amountArg]
  });
  expect(callBytes.slice(0, 5)).toEqual(OBELISK_PQ_ALLOWLISTED_MOVE_PREFIX);
  expect(callBytes[5]).toBe(1);
});

it('signs ML-DSA-65 v1 Obelisk PQ transactions and submits via createObeliskPqClient', async () => {
  const seed = new Uint8Array(32).fill(0x11);
  const keypair = MLDSA65Keypair.fromSeed(seed);
  const expectedSender = keypair.toSuiAddress();
  const calls: { method: string; params: unknown[] }[] = [];

  const mockFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    calls.push(body);
    if (body.method === 'dubhe_getAccountNonce') {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { sender: expectedSender, next_nonce: 7 } })
      );
    }
    if (body.method === 'dubhe_submitTransaction') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            chain_id: OBELISK_PQ_DEVNET_CHAIN_ID,
            digest: '01'.repeat(32),
            height: 8,
            success: true,
            event_count: 2,
            post_state_root: '22'.repeat(32),
            signer_count: 3,
            block_bcs_hex: '',
            finality_proof: {
              scheme: 'mldsa65-simplex-3of4-v1',
              consensus_namespace: 'DUBHE_CHAIN_CONSENSUS_V0',
              epoch: 0,
              view: 8,
              parent_view: 7,
              block_digest: '33'.repeat(32),
              proposal_hex: '',
              signer_count: 3,
              signer_indices: [0, 1, 2],
              signatures_hex: [],
              certificate_hex: ''
            }
          }
        })
      );
    }
    throw new Error(`Unexpected RPC method: ${body.method}`);
  };

  const payload = encodeObeliskAllowlistedMoveCommand({
    kind: 'Call',
    module: 'assets_system',
    function: 'mint',
    sharedObjects: ['DappStorage:mut']
  });
  const signed = await signObeliskPqTransaction({
    chainId: OBELISK_PQ_DEVNET_CHAIN_ID,
    signer: keypair,
    nonce: 7n,
    payload
  });
  expect(signed.senderHex).toBe(expectedSender);
  expect(signed.canonicalBytes.length).toBeGreaterThan(
    OBELISK_PQ_MLDSA65_SIGNATURE_LEN + OBELISK_PQ_MLDSA65_PUBLIC_KEY_LEN
  );

  const client = createObeliskPqClient({
    rpc: createObeliskRpc('http://127.0.0.1:8545', mockFetch),
    chainId: OBELISK_PQ_DEVNET_CHAIN_ID,
    signer: keypair
  });
  const receipt = await client.callMove({
    module: 'assets_system',
    function: 'mint',
    sharedObjects: ['DappStorage:mut']
  });
  expect(receipt.success).toBe(true);
  expect(receipt.height).toBe(8);
  expect(calls.map((c) => c.method)).toEqual(['dubhe_getAccountNonce', 'dubhe_submitTransaction']);
});

it('indexes generic Dubhe v2.0.0 SetRecord/DeleteRecord events and forwards custom Move events', async () => {
  const pkgAddr = `0x${'ab'.repeat(32)}`;
  const alice = `0x${'cd'.repeat(32)}`;
  const txHash1 = '11'.repeat(32);
  const txHash2 = '22'.repeat(32);
  const customEvents: string[] = [];

  const mockFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          chain_id: OBELISK_PQ_DEVNET_CHAIN_ID,
          chainId: OBELISK_PQ_DEVNET_CHAIN_ID,
          next_height: '3',
          nextHeight: '3',
          events: [
            {
              height: '1',
              transaction: txHash1,
              index: 0,
              event_type: '0x2::dubhe_events::Dubhe_Store_SetRecord',
              dubhe_record: {
                kind: 'set',
                dapp_key: `${'ab'.repeat(32)}::dapp_key::DappKey`,
                account: alice,
                key_hex: [bytesToHex(new TextEncoder().encode('rewards_balance'))],
                key_utf8: ['rewards_balance'],
                value_hex: [
                  bytesToHex(bcs.u256().serialize(500n).toBytes()),
                  bytesToHex(bcs.bool().serialize(false).toBytes())
                ]
              }
            },
            {
              height: '1',
              transaction: txHash1,
              index: 1,
              event_type: `${pkgAddr}::assets_system::AssetMinted`,
              bcs_hex: 'deadbeef',
              dubhe_record: null
            },
            {
              height: '2',
              transaction: txHash2,
              index: 0,
              event_type: '0x2::dubhe_events::Dubhe_Store_DeleteRecord',
              dubhe_record: {
                kind: 'delete',
                dapp_key: `${'ab'.repeat(32)}::dapp_key::DappKey`,
                account: alice,
                key_hex: [bytesToHex(new TextEncoder().encode('temp_flag'))],
                key_utf8: ['temp_flag'],
                value_hex: []
              }
            }
          ]
        }
      })
    );

  const source = createObeliskSource({
    rpc: createObeliskRpc('http://127.0.0.1:8545', mockFetch),
    chainId: OBELISK_PQ_DEVNET_CHAIN_ID,
    address: pkgAddr,
    fromHeight: 1n,
    resources: {
      rewards_balance: { fields: { amount: 'u256', transferable: 'bool' } },
      temp_flag: { fields: { active: 'bool' } }
    },
    onMoveEvent: (ev) => {
      if (ev.event_type) customEvents.push(ev.event_type);
    }
  });

  const page = await source.poll(1n);
  expect(page.next).toBe(3n);
  expect(page.events).toHaveLength(2);
  expect(page.events[0]).toMatchObject({
    resource: 'rewards_balance',
    owner: alice,
    change: { kind: 'set', value: { amount: '500', transferable: false } }
  });
  expect(page.events[1]).toMatchObject({
    resource: 'temp_flag',
    owner: alice,
    change: { kind: 'delete' }
  });
  expect(customEvents).toContain(`${pkgAddr}::assets_system::AssetMinted`);
  const store = new MultiChainIndex(':memory:');
  try {
    await store.sync(source);
    expect(
      store.getRecord({
        ...source.deployment,
        resource: 'rewards_balance',
        owner: alice
      })?.value
    ).toEqual({ amount: '500', transferable: false });
  } finally {
    store.close();
  }
});

it('round-trips ObeliskDeployment optional PQ metadata in deployment manifest', () => {
  const obeliskDep = {
    chain: 'obelisk' as const,
    chainId: OBELISK_PQ_DEVNET_CHAIN_ID,
    address: `0x${'ef'.repeat(32)}`,
    startHeight: '1',
    transaction: '00'.repeat(32),
    allowlistSha256: 'aa'.repeat(32),
    dappHubId: `0x${'01'.repeat(32)}`,
    dappStorageId: `0x${'02'.repeat(32)}`
  };
  const manifest = createDeploymentManifest(
    'merak',
    { asset_balance: { fields: { amount: 'u256' } } },
    [obeliskDep]
  );
  const parsed = parseDeploymentManifest(JSON.parse(JSON.stringify(manifest)));
  expect(getDeployment(parsed, 'obelisk', OBELISK_PQ_DEVNET_CHAIN_ID)).toEqual(obeliskDep);
});
