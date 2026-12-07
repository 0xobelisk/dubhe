import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Keypair, SystemProgram, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createClient } from '@0xobelisk/client/solana';
import { createSolanaSource, MultiChainIndex } from '@0xobelisk/client/indexer';
import { billingResource, codegenSolana } from '@0xobelisk/sui-common';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../guild-billing.config';
import { publishSolanaApp, solanaLocalRpc } from './solana-local-app';
import { localEndpoint } from './sui-local-app';

it.runIf(process.env.DUBHE_SOLANA_BILLING_E2E === '1')(
  'bills Guild writes from a separate Solana PDA',
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dubhe-solana-billing-'));
    const database = path.join(dir, 'billing.sqlite');
    let index = new MultiChainIndex(database);
    try {
      const name = dubheConfig.name;
      await codegenSolana(dir, dubheConfig);
      const project = path.join(dir, 'solana', name);
      const root = path.resolve(__dirname, '../..');
      await copyFile(
        path.join(root, 'solana/guild_billing/lib.rs'),
        path.join(project, 'src/lib.rs')
      );
      const lock = await readFile(path.join(root, 'solana/counter/Cargo.lock'), 'utf8');
      await writeFile(
        path.join(project, 'Cargo.lock'),
        lock.replace('name = "counter"', 'name = "' + name + '"')
      );
      const { connection, deployment, deployer } = await publishSolanaApp(
        dir,
        name,
        localEndpoint(solanaLocalRpc())
      );
      const player = Keypair.generate();
      const buyer = Keypair.generate();
      const treasury = Keypair.generate().publicKey;
      await sendAndConfirmTransaction(
        connection,
        new Transaction().add(
          ...[player.publicKey, buyer.publicKey, treasury].map((toPubkey) =>
            SystemProgram.transfer({
              fromPubkey: deployer.publicKey,
              toPubkey,
              lamports: 10_000_000
            })
          )
        ),
        [deployer]
      );
      const resources = { ...dubheConfig.resources, dubhe_billing: billingResource };
      const options = {
        connection,
        resources,
        structs: dubheConfig.structs,
        chainId: deployment.chainId
      };
      const program = (wallet: Keypair) =>
        createClient({
          ...options,
          billing: true,
          signer: {
            publicKey: wallet.publicKey,
            sendTransaction(transaction) {
              transaction.sign(wallet);
              return connection.sendRawTransaction(transaction.serialize(), {
                skipPreflight: true
              });
            }
          }
        }).program(deployment.address);
      const sponsor = program(deployer);
      const guild = program(player);
      const recipient = buyer.publicKey.toBase58();
      const owner = player.publicKey.toBase58();
      const key = ['7', '9007199254740993'] as const;
      const payload = guild.encodeRecord('weapon', {
        durability: '25',
        rarity: '4',
        name: 'Dawn',
        affixes: ['7', '23'],
        stats: { physical: { armor: '12', pierce: '15' }, power: '9007199254740997' }
      });
      const write = (opcode: number, contents: Uint8Array = new Uint8Array()) =>
        Buffer.concat([Buffer.from([opcode]), guild.encodeKey('weapon', key), contents]);
      const billing = () => guild.readResource('dubhe_billing');
      const vault = guild.recordPda('dubhe_billing');
      const rent = await connection.getMinimumBalanceForRentExemption(201);
      const source = createSolanaSource({
        ...options,
        programId: deployment.address,
        fromSlot: BigInt(deployment.startHeight)
      });
      const sync = async (expected: number) => {
        let count = 0;
        for (let i = 0; i < 150; i++) {
          const page = await index.sync(source);
          count += page.indexed;
          if (count === expected) break;
          if (!page.progressed) await new Promise((resolve) => setTimeout(resolve, 250));
        }
        expect(count).toBe(expected);
        expect(index.getRecord({ ...source.deployment, resource: 'dubhe_billing' })?.value).toEqual(
          await billing()
        );
      };

      await expect(guild.configureBilling(treasury.toBase58(), 10n, 2n)).rejects.toThrow(/failed/);
      await sponsor.configureBilling(treasury.toBase58(), 10n, 2n);
      await expect(guild.write('weapon', write(0, payload), key)).rejects.toThrow(/failed/);
      await sponsor.rechargeBilling(190n);
      await guild.write('weapon', write(0, payload), key);
      expect(await billing()).toMatchObject({ bytes: '35', credit: '110', pending: '80' });
      await sync(4);
      index.close();

      const armor = Buffer.alloc(4);
      armor.writeUInt32LE(42);
      await guild.write('weapon', write(2, armor), key);
      expect(await billing()).toMatchObject({
        bytes: '4',
        amount: '18',
        credit: '92',
        pending: '98'
      });
      await guild.transferResource('weapon', recipient, key);
      expect(await connection.getAccountInfo(guild.recordPda('weapon', owner, key))).toBeNull();
      expect(await guild.readResource('weapon', recipient, key)).toMatchObject({
        stats: { physical: { armor: '42', pierce: '15' } }
      });
      const before = await billing();
      await expect(guild.write('weapon', write(0, payload), key)).rejects.toThrow(/failed/);
      await expect(guild.settleBilling(player.publicKey.toBase58())).rejects.toThrow(/failed/);
      expect(await billing()).toEqual(before);
      await program(buyer).write('weapon', write(3), key);
      await sponsor.write('notice', Buffer.from([4, 7, 0, 0, 0]));
      expect(await billing()).toEqual(before);
      const beforeTreasury = await connection.getBalance(treasury);
      await guild.settleBilling(treasury.toBase58());
      expect(await connection.getBalance(treasury)).toBe(beforeTreasury + 178);
      expect(await connection.getBalance(vault)).toBe(rent + 12);
      index = new MultiChainIndex(database);
      await sync(8);
      index.close();
      index = new MultiChainIndex(':memory:');
      await sync(12);
    } finally {
      index.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
  540_000
);
