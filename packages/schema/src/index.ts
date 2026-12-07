export type Scalar = 'u8' | 'u32' | 'u64' | 'u128' | 'u256' | 'bool' | 'address';
export type ScalarValue = string | boolean;
export type FieldValue = ScalarValue | readonly FieldValue[] | { [field: string]: FieldValue };
export type RecordValue = Record<string, FieldValue>;
export type Structs = Record<string, Record<string, string>>;
export type FieldType = Scalar | 'String' | 'vector<u32>' | { fields: [string, FieldType][] };
export type FieldLimits = Record<
  string,
  { minBytes?: number; maxBytes?: number; maxItems?: number }
>;
export type ResourceDefinition = {
  fields: Record<string, string>;
  global?: boolean;
  keys?: string[];
  limits?: FieldLimits;
  transferable?: boolean;
};
export type Resources = Record<string, string | ResourceDefinition>;
export type StructuredResourceSchema = {
  name: string;
  fields: [string, FieldType][];
  global: boolean;
  keys?: [string, Scalar][];
  limits?: FieldLimits;
};

const scalars: ReadonlySet<string> = new Set([
  'u8',
  'u32',
  'u64',
  'u128',
  'u256',
  'bool',
  'address'
]);

function parseResources<T>(resources: Resources, allowKeys: boolean, resolve: (type: string) => T) {
  return Object.entries(resources).map(([name, definition]) => {
    const resource =
      typeof definition === 'string' ? { fields: { value: definition } } : definition;
    const fields = Object.entries(resource.fields);
    const keys = resource.keys ?? [];
    if (
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(name) ||
      (!allowKeys && keys.length > 0) ||
      new Set(keys).size !== keys.length ||
      keys.some(
        (key) =>
          !Object.prototype.hasOwnProperty.call(resource.fields, key) ||
          !scalars.has(resource.fields[key])
      ) ||
      !fields.length ||
      fields.length === keys.length ||
      fields.some(([field]) => !/^[A-Za-z_][A-Za-z_0-9]*$/.test(field))
    ) {
      throw new Error(`Unsupported indexed resource: ${name}`);
    }
    return {
      name,
      fields: fields
        .filter(([field]) => !keys.includes(field))
        .map(([field, type]): [string, T] => [field, resolve(type)]),
      global: resource.global === true,
      ...(keys.length
        ? { keys: keys.map((key): [string, Scalar] => [key, resource.fields[key] as Scalar]) }
        : {})
    };
  });
}

export function resourceSchemas(resources: Resources, allowKeys = false) {
  return parseResources(resources, allowKeys, (type): Scalar => {
    if (!scalars.has(type)) throw new Error(`Unsupported indexed resource field type: ${type}`);
    return type as Scalar;
  });
}

export function structuredResourceSchemas(
  resources: Resources,
  structs: Structs = {}
): StructuredResourceSchema[] {
  function resolve(type: string, ancestors: readonly string[] = []): FieldType {
    if (scalars.has(type)) return type as Scalar;
    if (type === 'String' || type === 'vector<u32>') return type;
    if (
      !Object.prototype.hasOwnProperty.call(structs, type) ||
      ancestors.includes(type) ||
      ancestors.length >= 8
    ) {
      throw new Error(`Unsupported indexed resource field type: ${type}`);
    }
    const fields = Object.entries(structs[type]);
    if (!fields.length || fields.some(([name]) => !/^[a-z][a-z0-9_]*$/.test(name))) {
      throw new Error(`Invalid struct layout: ${type}`);
    }
    return { fields: fields.map(([name, field]) => [name, resolve(field, [...ancestors, type])]) };
  }
  return parseResources(resources, true, (type) => resolve(type)).map((schema) => {
    const definition = resources[schema.name];
    const limits = typeof definition === 'string' ? undefined : definition.limits;
    if (!limits || !Object.keys(limits).length) return schema;
    for (const [path, bounds] of Object.entries(limits)) {
      const [field, ...nested] = path.split('.');
      let type = schema.fields.find(([name]) => name === field)?.[1];
      for (const part of nested) {
        type =
          typeof type === 'object' ? type.fields.find(([name]) => name === part)?.[1] : undefined;
      }
      const valid = (n: unknown) =>
        typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
      const entries = Object.keys(bounds);
      if (
        type === 'String' &&
        valid(bounds.maxBytes) &&
        valid(bounds.minBytes ?? 0) &&
        (bounds.minBytes ?? 0) <= bounds.maxBytes! &&
        entries.every((k) => k === 'maxBytes' || k === 'minBytes')
      )
        continue;
      if (type === 'vector<u32>' && valid(bounds.maxItems) && entries.length === 1) continue;
      throw new Error(`Invalid field limits at resources.${schema.name}.${path}`);
    }
    const ordered: FieldLimits = Object.fromEntries(
      Object.entries(limits)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([path, bounds]) => [
          path,
          bounds.maxItems !== undefined
            ? { maxItems: bounds.maxItems }
            : { minBytes: bounds.minBytes ?? 0, maxBytes: bounds.maxBytes }
        ])
    );
    return { ...schema, limits: ordered };
  });
}
export { keyedRecordLayout, scalarWidths } from './layout';
