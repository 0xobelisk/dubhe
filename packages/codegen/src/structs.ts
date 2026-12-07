import type { DubheConfig } from './types';

const portableTypes = new Set([
  'u8',
  'u32',
  'u64',
  'u128',
  'u256',
  'bool',
  'address',
  'String',
  'vector<u32>'
]);

export function structModule(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => '_' + letter.toLowerCase()).replace(/^_/, '');
}

export function validateStructs(config: DubheConfig) {
  const structs = config.structs ?? {};
  const modules = new Set([
    'dapp_key',
    'genesis',
    'error',
    'migrate',
    'user_storage_init',
    'init_test',
    'deploy_hook',
    ...Object.keys(config.resources ?? {}),
    ...Object.keys(config.objects ?? {}),
    ...Object.keys(config.scenes ?? {}),
    ...Object.keys(config.permits ?? {}),
    ...Object.keys(config.enums ?? {}).map(structModule)
  ]);
  const depths = new Map<string, number>();
  const visit = (name: string, ancestors: readonly string[]): number => {
    if (ancestors.includes(name)) throw new Error(`Recursive Dubhe struct ${name}`);
    let depth = depths.get(name) ?? 1;
    if (depth + ancestors.length > 8)
      throw new Error(`Dubhe struct nesting exceeds eight levels at ${name}`);
    if (depths.has(name)) return depth;
    for (const [, type] of Object.entries(structs[name])) {
      if (portableTypes.has(type)) continue;
      if (!Object.prototype.hasOwnProperty.call(structs, type))
        throw new Error(`Unknown field type ${type} in structs.${name}`);
      depth = Math.max(depth, 1 + visit(type, [...ancestors, name]));
    }
    depths.set(name, depth);
    return depth;
  };
  for (const [name, fields] of Object.entries(structs)) {
    const module = structModule(name);
    if (
      !/^[A-Z][A-Za-z0-9]*$/.test(name) ||
      portableTypes.has(name) ||
      modules.has(module) ||
      !Object.keys(fields).length ||
      Object.keys(fields).some((field) => !/^[a-z][a-z0-9_]*$/.test(field))
    ) {
      throw new Error(`Invalid Dubhe struct ${name}`);
    }
    modules.add(module);
  }
  for (const name of Object.keys(structs)) visit(name, []);
}
