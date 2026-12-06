import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { normalizeAddress, type Scalar, type ScalarValue } from '../indexed/types';

export function signature(name: string, inputs: readonly Scalar[]): string {
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(name)) throw new Error('Invalid EVM function or event name');
  return `${name}(${inputs.map((type) => (type.startsWith('u') ? 'uint' + type.slice(1) : type)).join(',')})`;
}

export const signatureHash = (value: string): string =>
  '0x' + bytesToHex(keccak_256(utf8ToBytes(value)));

export function encodeWord(type: Scalar, value: ScalarValue | bigint): string {
  if (type === 'address') {
    if (typeof value !== 'string') throw new Error('Expected an EVM address');
    return normalizeAddress('evm', value).slice(2).padStart(64, '0');
  }
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw new Error('Expected a boolean ABI value');
    return (value ? '1' : '0').padStart(64, '0');
  }
  if (typeof value !== 'bigint' && (typeof value !== 'string' || !/^\d+$/.test(value))) {
    throw new Error(`Expected an unsigned integer of type ${type}`);
  }
  const integer = BigInt(value);
  if (integer < 0n || integer >= 1n << BigInt(type.slice(1))) {
    throw new Error(`ABI value out of range for ${type}`);
  }
  return integer.toString(16).padStart(64, '0');
}

export function decodeWords(hex: string, types: readonly Scalar[]): ScalarValue[] {
  if (!/^0x[0-9a-f]*$/i.test(hex) || hex.length !== 2 + 64 * types.length) {
    throw new Error('Unexpected EVM ABI data length');
  }
  return types.map((type, index) => {
    const word = hex.slice(2 + index * 64, 66 + index * 64).toLowerCase();
    const integer = BigInt('0x' + word);
    const value =
      type === 'address'
        ? '0x' + word.slice(24)
        : type === 'bool'
          ? integer !== 0n
          : integer.toString();
    if (encodeWord(type, value) !== word)
      throw new Error(`Non-canonical EVM ABI value for ${type}`);
    return value;
  });
}

export function encodeCall(
  name: string,
  types: readonly Scalar[],
  values: readonly (ScalarValue | bigint)[]
): string {
  if (types.length !== values.length)
    throw new Error('EVM argument count does not match the signature');
  return (
    signatureHash(signature(name, types)).slice(0, 10) +
    types.map((type, i) => encodeWord(type, values[i])).join('')
  );
}
