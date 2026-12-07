import type { Component, DubheConfig } from './types';

export const fixedBillingBytes = new Map([
  ['u8', 1],
  ['bool', 1],
  ['u32', 4],
  ['u64', 8],
  ['u128', 16],
  ['u256', 32],
  ['address', 32]
]);

export function billableLeaves(
  type: string,
  path: string[],
  structs: NonNullable<DubheConfig['structs']>
): { type: string; path: string[] }[] {
  if (!Object.hasOwn(structs, type)) return [{ type, path }];
  return Object.entries(structs[type]).flatMap(([name, field]) =>
    billableLeaves(field, [...path, `field_${name}`], structs)
  );
}

export const billingResource = {
  global: true,
  fields: {
    sequence: 'u64',
    kind: 'u8',
    actor: 'address',
    amount: 'u256',
    bytes: 'u256',
    credit: 'u256',
    pending: 'u256',
    settled: 'u256'
  }
} satisfies Component;
