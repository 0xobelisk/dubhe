import { Buffer } from 'buffer';
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  hash,
  rpc,
  type Transaction,
  xdr
} from '@stellar/stellar-sdk';
import { createIndexClient } from '../indexed/client';
import {
  normalizeAddress,
  normalizeDeployment,
  structuredResourceSchemas,
  type RecordValue,
  type Resources,
  type Structs
} from '../indexed/types';
import {
  decodeStellarKey,
  decodeStellarRecord,
  encodeStellarKey,
  encodeStellarRecord,
  resourceKey,
  type StellarKey
} from './records';

export function stellarChainId(networkPassphrase: string) {
  return Buffer.from(hash(Buffer.from(networkPassphrase, 'utf8'))).toString('hex');
}

export interface StellarSigner {
  publicKey: string;
  signTransaction(transaction: Transaction): Transaction | Promise<Transaction>;
}

export function createClient(config: {
  server: rpc.Server;
  networkPassphrase: string;
  resources: Resources;
  structs?: Structs;
  signer?: StellarSigner;
  indexUrl?: string;
}) {
  const { server, networkPassphrase } = config;
  const chainId = stellarChainId(networkPassphrase);
  const schemas = new Map(
    structuredResourceSchemas(config.resources, config.structs).map((schema) => [
      schema.name,
      schema
    ])
  );
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;

  async function ensureChain() {
    if (stellarChainId((await server.getNetwork()).passphrase) !== chainId) {
      throw new Error('Stellar RPC network does not match deployment');
    }
  }

  async function submit(operation: xdr.Operation, data?: xdr.SorobanTransactionData) {
    const signer = config.signer;
    if (!signer) throw new Error('A signer is required for Stellar transactions');
    await ensureChain();
    const source = await server.getAccount(signer.publicKey);
    const builder = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase });
    if (data) builder.setSorobanData(data);
    const transaction = builder.addOperation(operation).setTimeout(60).build();
    const prepared = await server.prepareTransaction(transaction);
    const expectedHash = Buffer.from(prepared.hash());
    const signed = await signer.signTransaction(prepared);
    if (!expectedHash.equals(signed.hash()))
      throw new Error('The Stellar signer changed the transaction');
    const submitted = await server.sendTransaction(signed);
    if (submitted.status !== 'PENDING' && submitted.status !== 'DUPLICATE') {
      throw new Error(`Stellar did not accept transaction ${submitted.hash}: ${submitted.status}`);
    }
    const result = await server.pollTransaction(submitted.hash, { attempts: 20 });
    if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`Stellar transaction ${submitted.hash}: ${result.status}`);
    }
    return {
      transaction: submitted.hash,
      ledger: BigInt(result.ledger),
      returnValue: result.returnValue
    };
  }

  function schemaOf(resource: string) {
    const schema = schemas.get(resource);
    if (!schema) throw new Error(`Unknown Stellar resource: ${resource}`);
    return schema;
  }

  return {
    async ensureNativeAsset() {
      const asset = Asset.native();
      const id = asset.contractId(networkPassphrase);
      await ensureChain();
      const { entries } = await server.getLedgerEntries(new Contract(id).getFootprint());
      if (!entries.length) await submit(Operation.createStellarAssetContract({ asset }));
      return id;
    },
    async deploy(wasm: Uint8Array, constructorArgs?: xdr.ScVal[]) {
      if (!config.signer) throw new Error('An account signer is required for Stellar deployment');
      const upload = await submit(Operation.uploadContractWasm({ wasm: Buffer.from(wasm) }));
      if (upload.returnValue?.type !== 'scvBytes') throw new Error('Missing Stellar WASM hash');
      const publication = await submit(
        Operation.createCustomContract({
          address: Address.fromString(config.signer.publicKey),
          wasmHash: upload.returnValue.bytes.value,
          constructorArgs
        })
      );
      if (publication.returnValue?.type !== 'scvAddress')
        throw new Error('Missing Stellar contract ID');
      return { address: Address.fromScVal(publication.returnValue).toString(), ...publication };
    },
    contract(address: string) {
      const deployment = normalizeDeployment({ chain: 'stellar', chainId, address });
      const contract = new Contract(deployment.address);
      async function inspectResource(resource: string, owner?: string, input?: StellarKey) {
        const schema = schemaOf(resource);
        const key = resourceKey(deployment.address, schema, owner, input);
        await ensureChain();
        const result = await server.getLedgerEntries(key);
        if (!result.entries.length) return null;
        const [entry] = result.entries;
        if (
          result.entries.length !== 1 ||
          entry.key.toXDR('base64') !== key.toXDR('base64') ||
          entry.liveUntilLedgerSeq === undefined ||
          entry.val.type !== 'contractData'
        ) {
          throw new Error('Stellar RPC returned an invalid persistent ledger entry');
        }
        if (entry.liveUntilLedgerSeq < result.latestLedger) return null;
        return {
          value: decodeStellarRecord(schema, entry.val.contractData.val),
          liveUntilLedger: entry.liveUntilLedgerSeq
        };
      }
      return {
        deployment,
        write(method: string, args: xdr.ScVal[] = []) {
          return submit(contract.call(method, ...args));
        },
        encodeKey(resource: string, key: StellarKey) {
          return encodeStellarKey(schemaOf(resource), key);
        },
        encodeRecord(resource: string, value: RecordValue) {
          return encodeStellarRecord(schemaOf(resource), value);
        },
        async transferResource(resource: string, recipient: string, key: StellarKey) {
          const schema = schemaOf(resource);
          const definition = config.resources[resource];
          if (!schema.keys || typeof definition === 'string' || !definition.transferable)
            throw new Error('Stellar resource cannot be transferred: ' + resource);
          const signer = config.signer;
          if (!signer) throw new Error('A signer is required for Stellar transfers');
          return submit(
            contract.call(
              'dubhe_transfer',
              xdr.ScVal.scvSymbol(resource),
              Address.fromString(signer.publicKey).toScVal(),
              encodeStellarKey(schema, key)!,
              Address.fromString(normalizeAddress('stellar', recipient)).toScVal()
            )
          );
        },
        inspectResource,
        async readResource(resource: string, owner?: string, key?: StellarKey) {
          return (await inspectResource(resource, owner, key))?.value ?? null;
        },
        restoreResource(resource: string, owner?: string, input?: StellarKey) {
          const key = resourceKey(deployment.address, schemaOf(resource), owner, input);
          const data = new SorobanDataBuilder().setReadWrite([key]).build();
          return submit(Operation.restoreFootprint({}), data);
        },
        query(resource: string, owner?: string, input?: StellarKey) {
          if (!index) throw new Error('An index URL is required to query indexed records');
          const schema = schemas.get(resource);
          const key = schema && encodeStellarKey(schema, input);
          return index.getRecord({
            ...deployment,
            resource,
            owner,
            key: key && decodeStellarKey(schema!, key)
          });
        }
      };
    }
  };
}
