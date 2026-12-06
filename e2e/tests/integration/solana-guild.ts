import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Keypair, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';
import { codegenSolana } from '@0xobelisk/sui-common';
import { createClient } from '@0xobelisk/client/solana';
import { createSolanaSource } from '@0xobelisk/client/indexer';
import { expect } from 'vitest';
import { dubheConfig } from '../../guild-inventory.config';
import type { Fixture } from './guild-inventory.test';
import { localEndpoint } from './sui-local-app';
import { publishSolanaApp, solanaLocalRpc } from './solana-local-app';

export async function prepareSolanaGuild(
  root: string,
  dir: string,
  indexUrl: string
): Promise<Fixture> {
  const { name, resources, structs } = dubheConfig;
  const fixture = path.join(root, 'solana', name);
  const project = path.join(dir, 'solana', name);
  await cp(fixture, project, { recursive: true });
  await codegenSolana(dir, dubheConfig);
  const lock = await readFile(path.join(root, 'solana/counter/Cargo.lock'), 'utf8');
  await writeFile(
    path.join(project, 'Cargo.lock'),
    lock.replace('name = "counter"', 'name = "' + name + '"')
  );
  const rpc = localEndpoint(solanaLocalRpc());
  const { connection, deployment, deployer } = await publishSolanaApp(dir, name, rpc);
  const recipient = Keypair.generate();
  const owner = deployer.publicKey.toBase58();
  const recipientAddress = recipient.publicKey.toBase58();
  const commitment = 'confirmed';
  const program = (wallet: Keypair) =>
    createClient({
      connection,
      resources: resources!,
      structs,
      indexUrl,
      commitment,
      chainId: deployment.chainId,
      signer: {
        publicKey: wallet.publicKey,
        sendTransaction(transaction) {
          transaction.sign(wallet);
          return connection.sendRawTransaction(transaction.serialize());
        }
      }
    }).program(deployment.address);
  const app = program(deployer);
  const resource = 'weapon';
  const send = async (payer: Keypair, instructions: TransactionInstruction[], canFail = false) => {
    const latest = await connection.getLatestBlockhash('confirmed');
    const tx = new Transaction({ ...latest, feePayer: payer.publicKey }).add(...instructions);
    tx.sign(payer);
    const signature = await connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: canFail
    });
    const result = await connection.confirmTransaction({ ...latest, signature }, commitment);
    return { signature, error: result.value.err };
  };
  const fund = async (to: Keypair['publicKey'], lamports: number) => {
    const { error } = await send(deployer, [
      SystemProgram.transfer({
        fromPubkey: deployer.publicKey,
        toPubkey: to,
        lamports
      })
    ]);
    expect(error).toBeNull();
  };
  // The non-owner pays their own fee for the negative authorization check.
  await fund(recipient.publicKey, 10_000_000);
  return {
    deployment,
    owner,
    recipient: recipientAddress,
    source: createSolanaSource({
      connection,
      chainId: deployment.chainId,
      programId: deployment.address,
      fromSlot: BigInt(deployment.startHeight),
      resources: resources!,
      structs
    }),
    async mint(key, values) {
      const data = Buffer.concat([
        Buffer.from([0]),
        app.encodeKey(resource, key),
        app.encodeRecord(resource, values)
      ]);
      return (await app.write(resource, data, key)).transaction;
    },
    async repair(key, armor) {
      const field = Buffer.alloc(4);
      field.writeUInt32LE(Number(armor));
      const data = Buffer.concat([Buffer.from([2]), app.encodeKey(resource, key), field]);
      return (await app.write(resource, data, key)).transaction;
    },
    async rejectNonOwner(key) {
      const expectedSource = app.recordPda(resource, owner, key);
      const thirdOwner = Keypair.generate().publicKey.toBase58();
      const forged = program(recipient).buildTransferInstruction(resource, thirdOwner, key);
      forged.keys[1] = { ...forged.keys[1], pubkey: expectedSource };
      const { error } = await send(recipient, [forged], true);
      expect(error).toEqual({ InstructionError: [0, 'InvalidSeeds'] });
    },
    async assertRollback(key) {
      const source = app.recordPda(resource, owner, key);
      const target = app.recordPda(resource, recipientAddress, key);
      const accounts = [source, target];
      const before = await connection.getMultipleAccountsInfo(accounts, commitment);
      expect(before[0]?.data.length).toBe(180);
      expect(before[1]).toBeNull();
      const transfer = app.buildTransferInstruction(resource, recipientAddress, key);
      const failAfterTransfer = new TransactionInstruction({
        programId: transfer.programId,
        keys: transfer.keys,
        data: Buffer.from([255])
      });
      const { error, signature } = await send(deployer, [transfer, failAfterTransfer], true);
      expect(error).toEqual({ InstructionError: [1, 'InvalidInstructionData'] });
      const failed = await connection.getTransaction(signature, {
        commitment,
        maxSupportedTransactionVersion: 0
      });
      expect(failed?.meta?.err).toEqual(error);
      const tag = Buffer.from('dubhe:v2').toString('base64');
      expect(
        failed?.meta?.logMessages?.filter((line) => line.startsWith('Program data: ' + tag + ' '))
      ).toHaveLength(2);
      expect(await connection.getMultipleAccountsInfo(accounts, commitment)).toEqual(before);
      return signature;
    },
    async transfer(key) {
      const source = app.recordPda(resource, owner, key);
      const target = app.recordPda(resource, recipientAddress, key);
      expect(source.equals(target)).toBe(false);
      expect((await connection.getAccountInfo(source, commitment))?.data.length).toBe(180);
      // Receiving rent in advance does not prevent the PDA from being initialized.
      await fund(target, 2_000_000);
      const result = await app.transferResource(resource, recipientAddress, key);
      expect(await connection.getAccountInfo(source, commitment)).toBeNull();
      const destination = await connection.getAccountInfo(target, commitment);
      expect(destination?.owner.toBase58()).toBe(deployment.address);
      expect(destination?.data.length).toBe(180);
      return result.transaction;
    },
    read: (address, key) => app.readResource(resource, address, key),
    query: (address, key) => app.query(resource, address, key)
  };
}
