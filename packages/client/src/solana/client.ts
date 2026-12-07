import { Buffer } from 'buffer';
import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  type Commitment
} from '@solana/web3.js';
import { createIndexClient } from '../indexed/client';
import {
  normalizeDeployment,
  type Deployment,
  type RecordValue,
  type Resources,
  type Structs
} from '../indexed/types';
import { decodeRecord, recordAddress, solanaSchemas } from './records';
import {
  keyedAddress,
  packKey,
  packRecord,
  unpackAccount,
  unpackKey,
  type SolanaKey
} from './keyed';

export interface SolanaSigner {
  publicKey: PublicKey;
  sendTransaction(transaction: Transaction, connection: Connection): Promise<string>;
}

export function createClient(config: {
  connection: Connection;
  chainId: string;
  resources: Resources;
  structs?: Structs;
  signer?: SolanaSigner;
  indexUrl?: string;
  commitment?: Commitment;
  billing?: true;
}) {
  const { connection } = config;
  const commitment = config.commitment ?? 'confirmed';
  const { schemas, legacy } = solanaSchemas(config.resources, config.structs);
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;

  async function ensureChain() {
    if ((await connection.getGenesisHash()) !== config.chainId) {
      throw new Error('Solana RPC genesis hash does not match its deployment');
    }
  }

  function getSchema(resource: string) {
    const schema = schemas.get(resource);
    if (!schema) throw new Error(`Unknown Solana resource: ${resource}`);
    return schema;
  }

  return {
    program(address: string) {
      const deployment: Deployment = normalizeDeployment({
        chain: 'solana',
        chainId: config.chainId,
        address
      });
      const program = new PublicKey(deployment.address);
      const pda = (resource: string) =>
        PublicKey.findProgramAddressSync(
          [Buffer.from('dubhe'), Buffer.from(resource), Buffer.alloc(0)],
          program
        )[0];
      const billingAccounts = [
        { pubkey: pda('dubhe_billing_config'), isSigner: false, isWritable: false },
        { pubkey: pda('dubhe_billing'), isSigner: false, isWritable: true }
      ];
      const systemAccount = { pubkey: SystemProgram.programId, isSigner: false, isWritable: false };
      const extraAccounts = config.billing ? billingAccounts : [];
      const u64 = (value: bigint) => {
        const bytes = Buffer.alloc(8);
        bytes.writeBigUInt64LE(value);
        return bytes;
      };
      function accountFor(resource: string, owner?: PublicKey, input?: SolanaKey) {
        const schema = getSchema(resource);
        if (schema.keys) {
          if (!owner || !input)
            throw new Error(`Solana keyed resource requires its owner and key: ${resource}`);
          return keyedAddress(program, resource, owner, packKey(schema, input));
        }
        if (input?.length) throw new Error(`Solana resource does not have keys: ${resource}`);
        return recordAddress(program, schema, owner);
      }

      async function send(instruction: TransactionInstruction, signer: SolanaSigner) {
        await ensureChain();
        const latest = await connection.getLatestBlockhash(commitment);
        const transaction = new Transaction({ ...latest, feePayer: signer.publicKey }).add(
          instruction
        );
        const signature = await signer.sendTransaction(transaction, connection);
        const response = await connection.confirmTransaction({ ...latest, signature }, commitment);
        if (response.value.err)
          throw new Error(
            `Solana transaction failed: ${signature}: ${JSON.stringify(response.value.err)}`
          );
        return { transaction: signature, slot: BigInt(response.context.slot) };
      }

      function buildTransferInstruction(
        resource: string,
        recipient: string,
        input: SolanaKey,
        opcode = 1
      ) {
        const signer = config.signer;
        const schema = getSchema(resource);
        const definition = config.resources[resource];
        if (!signer) throw new Error('A signer is required for Solana writes');
        if (!schema.keys || typeof definition === 'string' || !definition.transferable)
          throw new Error(`Solana resource cannot be transferred: ${resource}`);
        if (!Number.isInteger(opcode) || opcode < 0 || opcode > 255)
          throw new Error('Invalid Solana transfer opcode');
        const destination = new PublicKey(recipient);
        const key = packKey(schema, input);
        return new TransactionInstruction({
          programId: program,
          keys: [
            { pubkey: signer.publicKey, isSigner: true, isWritable: true },
            {
              pubkey: keyedAddress(program, resource, signer.publicKey, key),
              isSigner: false,
              isWritable: true
            },
            {
              pubkey: keyedAddress(program, resource, destination, key),
              isSigner: false,
              isWritable: true
            },
            systemAccount,
            ...extraAccounts
          ],
          data: Buffer.concat([Buffer.from([opcode]), key, destination.toBuffer()])
        });
      }

      function billingInstruction(
        opcode: number,
        args: Buffer[],
        accounts: typeof billingAccounts = []
      ) {
        const signer = config.signer;
        if (!config.billing || !signer)
          throw new Error('Solana billing requires a signer and billing configuration');
        const billing = billingAccounts.map((account, i) => ({
          ...account,
          isWritable: i === 1 || opcode === 240
        }));
        return send(
          new TransactionInstruction({
            programId: program,
            keys: [
              { pubkey: signer.publicKey, isSigner: true, isWritable: true },
              ...billing,
              ...accounts
            ],
            data: Buffer.concat([Buffer.from([opcode]), ...args])
          }),
          signer
        );
      }

      return {
        deployment,
        configureBilling(treasury: string, base: bigint, byte: bigint) {
          const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
          const authority = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
          return billingInstruction(
            240,
            [new PublicKey(treasury).toBuffer(), u64(base), u64(byte)],
            [{ pubkey: authority, isSigner: false, isWritable: false }, systemAccount]
          );
        },
        rechargeBilling(amount: bigint) {
          return billingInstruction(241, [u64(amount)], [systemAccount]);
        },
        settleBilling(treasury: string) {
          return billingInstruction(
            242,
            [],
            [{ pubkey: new PublicKey(treasury), isSigner: false, isWritable: true }]
          );
        },
        refundBilling(amount: bigint) {
          return billingInstruction(243, [u64(amount)]);
        },
        recordPda(resource: string, owner?: string, key?: SolanaKey) {
          return accountFor(resource, owner === undefined ? undefined : new PublicKey(owner), key);
        },
        encodeKey(resource: string, key: SolanaKey) {
          return packKey(getSchema(resource), key);
        },
        encodeRecord(resource: string, value: RecordValue) {
          return packRecord(getSchema(resource), value);
        },
        buildTransferInstruction,
        async transferResource(resource: string, recipient: string, key: SolanaKey, opcode = 1) {
          const instruction = buildTransferInstruction(resource, recipient, key, opcode);
          return send(instruction, config.signer!);
        },
        async write(resource: string, instructionData: Uint8Array, input?: SolanaKey) {
          const signer = config.signer;
          if (!signer) throw new Error('A signer is required for Solana writes');
          const schema = getSchema(resource);
          const account = accountFor(resource, schema.global ? undefined : signer.publicKey, input);
          return send(
            new TransactionInstruction({
              programId: program,
              keys: [
                { pubkey: signer.publicKey, isSigner: true, isWritable: true },
                { pubkey: account, isSigner: false, isWritable: true },
                systemAccount,
                ...(schema.global ? [] : extraAccounts)
              ],
              data: Buffer.from(instructionData)
            }),
            signer
          );
        },
        async readResource(resource: string, owner?: string, key?: SolanaKey) {
          await ensureChain();
          const schema = getSchema(resource);
          const ownerKey = owner === undefined ? undefined : new PublicKey(owner);
          const address = accountFor(resource, ownerKey, key);
          const account = await connection.getAccountInfo(address, commitment);
          if (
            account === null ||
            (account.owner.equals(SystemProgram.programId) && !account.data.length)
          )
            return null;
          if (!account.owner.equals(program))
            throw new Error('Solana resource account has the wrong owner');
          return schema.keys
            ? unpackAccount(schema, account.data, ownerKey!, packKey(schema, key!))
            : decodeRecord(legacy.get(resource)!, account.data);
        },
        query(resource: string, owner?: string, input?: SolanaKey) {
          if (!index) throw new Error('An index URL is required to query indexed records');
          const schema = schemas.get(resource);
          if (!schema?.keys) {
            if (input?.length) throw new Error(`Solana resource does not have keys: ${resource}`);
            return index.getRecord({ ...deployment, resource, owner });
          }
          if (!owner || !input)
            throw new Error(`Solana keyed resource requires its owner and key: ${resource}`);
          const key = unpackKey(schema, packKey(schema, input));
          return index.getRecord({ ...deployment, resource, owner, key });
        }
      };
    }
  };
}
