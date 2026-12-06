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
  expect(manifest.schemaHash).toBe(
    '39de6bcbd5d69e32518bad5056a7925e3240f955f1e8f4c097c9643c06dfbfbc'
  );
  const restored = parseDeploymentManifest(JSON.parse(JSON.stringify(manifest)));
  expect(getDeployment(restored, 'solana', solana.chainId)).toEqual(solana);
  expect(() => assertDeploymentSchema(restored, 'counter', resources)).not.toThrow();
  expect(() =>
    assertDeploymentSchema(restored, 'counter', {
      value: { fields: { second: 'u64', first: 'u32' } }
    })
  ).toThrow('schema');
});

it('fingerprints field bounds and rejects bounds on an incompatible field', () => {
  const guild = {
    weapon: {
      fields: { season: 'u32', name: 'String', affixes: 'vector<u32>' },
      keys: ['season'],
      limits: { affixes: { maxItems: 8 }, name: { maxBytes: 64 } }
    }
  };
  const manifest = createDeploymentManifest('guild', guild);
  expect(() =>
    assertDeploymentSchema(manifest, 'guild', {
      weapon: {
        ...guild.weapon,
        limits: { name: { minBytes: 0, maxBytes: 64 }, affixes: { maxItems: 8 } }
      }
    })
  ).not.toThrow();
  expect(() =>
    assertDeploymentSchema(manifest, 'guild', {
      weapon: { ...guild.weapon, limits: { ...guild.weapon.limits, affixes: { maxItems: 9 } } }
    })
  ).toThrow('schema');
  expect(() =>
    createDeploymentManifest('guild', {
      weapon: { ...guild.weapon, limits: { affixes: { maxBytes: 8 } } }
    })
  ).toThrow('Invalid field limits');
});

it('rejects ambiguous deployment entries and invalid heights', () => {
  expect(() => createDeploymentManifest('counter', resources, [solana, solana])).toThrow(
    'Duplicate'
  );
  expect(() =>
    createDeploymentManifest('counter', resources, [{ ...solana, startHeight: '-1' }])
  ).toThrow('height');
});
