import { keccak_256 } from '@noble/hashes/sha3';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

export function starknetSelector(name: string): string {
  const hash = keccak_256(utf8ToBytes(name));
  hash[0] &= 3;
  return '0x' + BigInt('0x' + bytesToHex(hash)).toString(16);
}
