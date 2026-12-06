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
  resourceSchemas,
  type Deployment,
  type Resources
} from '../indexed/types';
import { decodeRecord, recordAddress } from './records';

export interface SolanaSigner {
  publicKey: PublicKey;
  sendTransaction(transaction: Transaction, connection: Connection): Promise<string>;
}

export function createClient(config: {
  connection: Connection;
  chainId: string;
  resources: Resources;
  signer?: SolanaSigner;
  indexUrl?: string;
  commitment?: Commitment;
}) {
  const { connection } = config;
  const commitment = config.commitment ?? 'confirmed';
  const schemas = new Map(resourceSchemas(config.resources).map((schema) => [schema.name, schema]));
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
      return {
        deployment,
        async write(resource: string, instructionData: Uint8Array) {
          const signer = config.signer;
          if (!signer) throw new Error('A signer is required for Solana writes');
          await ensureChain();
          const schema = getSchema(resource);
          const account = recordAddress(
            program,
            schema,
            schema.global ? undefined : signer.publicKey
          );
          const latest = await connection.getLatestBlockhash(commitment);
          const transaction = new Transaction({ ...latest, feePayer: signer.publicKey }).add(
            new TransactionInstruction({
              programId: program,
              keys: [
                { pubkey: signer.publicKey, isSigner: true, isWritable: true },
                { pubkey: account, isSigner: false, isWritable: true },
                { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }
              ],
              data: Buffer.from(instructionData)
            })
          );
          const signature = await signer.sendTransaction(transaction, connection);
          const response = await connection.confirmTransaction(
            { ...latest, signature },
            commitment
          );
          if (response.value.err) throw new Error(`Solana transaction failed: ${signature}`);
          return { transaction: signature, slot: BigInt(response.context.slot) };
        },
        async readResource(resource: string, owner?: string) {
          await ensureChain();
          const schema = getSchema(resource);
          const address = recordAddress(
            program,
            schema,
            owner === undefined ? undefined : new PublicKey(owner)
          );
          const account = await connection.getAccountInfo(address, commitment);
          if (
            account === null ||
            (account.owner.equals(SystemProgram.programId) && !account.data.length)
          )
            return null;
          if (!account.owner.equals(program))
            throw new Error('Solana resource account has the wrong owner');
          return decodeRecord(schema, account.data);
        },
        query(resource: string, owner?: string) {
          if (!index) throw new Error('An index URL is required to query indexed records');
          return index.getRecord({ ...deployment, resource, owner });
        }
      };
    }
  };
}
