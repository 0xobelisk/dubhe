import { Keypair, type Connection } from '@solana/web3.js';
import { expect, it } from 'vitest';
import { createSolanaSource } from './solana';
import { MultiChainIndex } from './store';

const publicKey = () => Keypair.generate().publicKey;
const program = publicKey();
const otherProgram = publicKey();
const owner = publicKey();
const chainId = publicKey().toBase58();
const tag = Buffer.from('dubhe:v1').toString('base64');
const label = Buffer.from('value').toString('base64');
const event = (value: number) =>
  `Program data: ${tag} ${label} ${owner.toBuffer().toString('base64')} ${Buffer.from([value, 0, 0, 0]).toString('base64')}`;
const base = {
  getGenesisHash: async () => chainId,
  getFirstAvailableBlock: async () => 8,
  getSlot: async () => 12,
  getBlocks: async () => [10]
};
const resources = { value: 'u32' };

it('indexes successful Solana program logs without using foreign or rolled-back CPI events', async () => {
  const connection = {
    ...base,
    getBlock: async () => ({
      transactions: [
        {
          transaction: { signatures: ['solana-tx'] },
          meta: {
            err: null,
            logMessages: [
              `Program ${otherProgram} invoke [1]`,
              event(44),
              `Program ${program} invoke [2]`,
              event(73),
              `Program ${program} failed: custom error`,
              `Program ${program} invoke [2]`,
              event(2),
              `Program ${program} success`,
              `Program ${otherProgram} success`
            ]
          }
        }
      ]
    })
  } as unknown as Connection;
  const source = createSolanaSource({
    connection,
    chainId,
    programId: program.toBase58(),
    fromSlot: 10n,
    resources
  });
  const index = new MultiChainIndex(':memory:');
  try {
    expect(await index.sync(source)).toEqual({ progressed: true, indexed: 1 });
    expect(
      index.getRecord({ ...source.deployment, resource: 'value', owner: owner.toBase58() })
    ).toMatchObject({
      value: { value: '2' },
      height: '10',
      transaction: 'solana-tx'
    });
    expect(
      index.getRecord({
        ...source.deployment,
        chainId: publicKey().toBase58(),
        resource: 'value',
        owner: owner.toBase58()
      })
    ).toBeNull();
  } finally {
    index.close();
  }
});
