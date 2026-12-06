import { expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import {
  assertDeploymentSchema,
  createDeploymentManifest,
  getDeployment,
  parseDeploymentManifest
} from '.';

const resources = { value: { fields: { first: 'u32', second: 'u64' } } };
const solana = {
  chain: 'solana' as const,
  chainId: Keypair.generate().publicKey.toBase58(),
  address: Keypair.generate().publicKey.toBase58(),
  startHeight: '9007199254740993',
  transaction: 'deployment'
};

it('round trips deployment metadata without changing a Solana address or a large slot', () => {
  const manifest = createDeploymentManifest('counter', resources, [solana]);
  const restored = parseDeploymentManifest(JSON.parse(JSON.stringify(manifest)));
  expect(getDeployment(restored, 'solana', solana.chainId)).toEqual(solana);
  expect(() => assertDeploymentSchema(restored, 'counter', resources)).not.toThrow();
  expect(() =>
    assertDeploymentSchema(restored, 'counter', {
      value: { fields: { second: 'u64', first: 'u32' } }
    })
  ).toThrow('schema');
});

it('rejects ambiguous deployment entries and invalid heights', () => {
  expect(() => createDeploymentManifest('counter', resources, [solana, solana])).toThrow(
    'Duplicate'
  );
  expect(() =>
    createDeploymentManifest('counter', resources, [{ ...solana, startHeight: '-1' }])
  ).toThrow('height');
});
