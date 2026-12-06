import { Address, scValToNative, xdr } from '@stellar/stellar-sdk';
import { normalizeAddress, type RecordValue, type resourceSchemas } from '../indexed/types';

export type StellarResourceSchema = ReturnType<typeof resourceSchemas>[number];

export function resourceKey(contract: string, schema: StellarResourceSchema, owner?: string) {
  if (schema.global === (owner !== undefined))
    throw new Error('Invalid owner for Stellar resource');
  const parts: xdr.ScVal[] = [xdr.ScVal.scvSymbol('dubhe'), xdr.ScVal.scvSymbol(schema.name)];
  if (owner !== undefined)
    parts.push(Address.fromString(normalizeAddress('stellar', owner)).toScVal());
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contract).toScAddress(),
      key: xdr.ScVal.scvVec(parts),
      durability: xdr.ContractDataDurability.persistent
    })
  );
}

export function decodeStellarRecord(schema: StellarResourceSchema, value: xdr.ScVal): RecordValue {
  if (value.type !== 'scvMap') throw new Error('Invalid Dubhe Stellar record');
  const raw = value.map ?? [];
  const fields = new Map(
    raw.map(({ key, val }) => {
      if (key.type !== 'scvSymbol') throw new Error('Invalid Dubhe Stellar field name');
      return [key.sym.toString(), val];
    })
  );
  if (raw.length !== schema.fields.length || fields.size !== raw.length) {
    throw new Error('Invalid Dubhe Stellar fields');
  }
  return Object.fromEntries(
    schema.fields.map(([name, type]) => {
      const field = fields.get(`field_${name}`);
      const repr = type === 'u8' ? 'u32' : type;
      const kind = `scv${repr[0].toUpperCase()}${repr.slice(1)}`;
      if (!field || field.type !== kind) throw new Error(`Invalid Stellar field ${name}`);
      if (type === 'address')
        return [name, normalizeAddress('stellar', Address.fromScVal(field).toString())];
      const decoded = scValToNative(field);
      if (type === 'bool') return [name, decoded as boolean];
      if (type === 'u8' && decoded > 255) throw new Error(`Stellar field ${name} is out of range`);
      return [name, String(decoded)];
    })
  );
}
