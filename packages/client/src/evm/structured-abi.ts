import { AbiCoder, ParamType } from 'ethers';
import {
  normalizeAddress,
  type FieldType,
  type FieldValue,
  type Scalar,
  type ScalarValue
} from '../indexed/types';
import { encodeCall, signatureHash } from './abi';

const abi = AbiCoder.defaultAbiCoder();

export function abiType(type: FieldType): string {
  if (typeof type === 'object')
    return `(${type.fields.map(([, field]) => abiType(field)).join(',')})`;
  if (type === 'String') return 'string';
  if (type === 'vector<u32>') return 'uint32[]';
  return type.startsWith('u') ? 'uint' + type.slice(1) : type;
}

function decodeValue(type: FieldType, value: unknown): FieldValue {
  if (typeof type === 'object') {
    const tuple = value as readonly unknown[];
    return Object.fromEntries(
      type.fields.map(([name, field], i) => [name, decodeValue(field, tuple[i])])
    );
  }
  if (type === 'vector<u32>')
    return Array.from(value as readonly bigint[], (item) => item.toString());
  if (type === 'String' || type === 'bool') return value as string | boolean;
  if (type === 'address') return normalizeAddress('evm', value as string);
  return (value as bigint).toString();
}

export function decodePayload(hex: string, fields: readonly FieldType[]): FieldValue[] {
  const types = fields.map(abiType);
  const result = abi.decode(types, hex);
  if (abi.encode(types, result) !== hex.toLowerCase())
    throw new Error('Non-canonical EVM ABI payload');
  return fields.map((type, i) => decodeValue(type, result[i]));
}

export type AbiArgument = string | boolean | bigint | readonly AbiArgument[];

export function encodeStructuredCall(
  name: string,
  inputs: readonly string[],
  values: readonly AbiArgument[]
) {
  if (inputs.every((type) => /^(u(8|32|64|128|256)|bool|address)$/.test(type))) {
    return encodeCall(
      name,
      inputs as readonly Scalar[],
      values as readonly (ScalarValue | bigint)[]
    );
  }
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new Error('Invalid EVM function name');
  const params = inputs.map((type) =>
    ParamType.from(/^u(8|32|64|128|256)$/.test(type) ? 'uint' + type.slice(1) : type)
  );
  const signature = `${name}(${params.map((param) => param.format('sighash')).join(',')})`;
  return signatureHash(signature).slice(0, 10) + abi.encode(params, values).slice(2);
}
