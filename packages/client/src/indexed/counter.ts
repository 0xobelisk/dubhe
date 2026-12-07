import { resourceSchemas, type Resources } from './types';

export function counterResource(resources: Resources): string {
  const [schema, ...tail] = resourceSchemas(resources);
  if (
    !schema ||
    tail.length ||
    schema.global ||
    schema.fields.length !== 1 ||
    schema.fields[0][0] !== 'value' ||
    schema.fields[0][1] !== 'u64'
  ) {
    throw new Error('Expected one owner-scoped resource with a u64 value field');
  }
  return schema.name;
}

export function u64(value: string | bigint): bigint {
  if (
    typeof value !== 'bigint' &&
    (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value))
  ) {
    throw new Error('Expected a decimal u64');
  }
  const integer = BigInt(value);
  if (integer < 0n || integer > 0xffffffffffffffffn) throw new Error('Value exceeds u64');
  return integer;
}

export function counterValue(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'bigint') {
    throw new Error('Counter value must preserve integer precision');
  }
  return { value: u64(value).toString() };
}
