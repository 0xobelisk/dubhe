import type { FieldType, Scalar, StructuredResourceSchema } from './index';

export const scalarWidths: Record<Scalar, number> = {
  u8: 1,
  u32: 4,
  u64: 8,
  u128: 16,
  u256: 32,
  bool: 1,
  address: 32
};

/** Fixed account capacity for the packed keyed-record profile. */
export function keyedRecordLayout(schema: StructuredResourceSchema) {
  if (schema.global || !schema.keys?.length)
    throw new Error('Keyed accounts require an owner and a resource key');
  const keyBytes = schema.keys.reduce((size, [, type]) => size + scalarWidths[type], 0);
  function width(type: FieldType, path: string): number {
    if (typeof type === 'object')
      return type.fields.reduce(
        (size, [field, child]) => size + width(child, path + '.' + field),
        0
      );
    const limits = schema.limits?.[path];
    if (type === 'String' && limits?.maxBytes !== undefined) return 4 + limits.maxBytes;
    if (type === 'vector<u32>' && limits?.maxItems !== undefined) return 4 + 4 * limits.maxItems;
    if (type === 'String' || type === 'vector<u32>')
      throw new Error(`Missing account bound for ${schema.name}.${path}`);
    return scalarWidths[type];
  }
  const payloadBytes = schema.fields.reduce((sum, [name, type]) => sum + width(type, name), 0);
  // Reserve space for the signatures, account metas and instruction framing of a legacy packet.
  if (keyBytes > 128 || payloadBytes > 768)
    throw new Error(`Keyed Solana resource exceeds its packet budget: ${schema.name}`);
  const headerBytes = 8 + 1 + 32 + keyBytes + 2;
  return { keyBytes, payloadBytes, headerBytes, accountBytes: headerBytes + payloadBytes };
}
