import { structModule } from '@0xobelisk/codegen';
import path from 'path';
import type { DubheConfig } from '../../types';
import { formatAndWriteMove } from '../formatAndWrite';

export async function generateStructs(config: DubheConfig, dir: string) {
  const structs = config.structs ?? {};
  const moveType = (type: string) =>
    type === 'String'
      ? 'std::ascii::String'
      : Object.prototype.hasOwnProperty.call(structs, type)
      ? `${config.name}::${structModule(type)}::${type}`
      : type;
  const read = (type: string) => {
    if (type === 'String') return 'dubhe::bcs::peel_string(bytes)';
    if (Object.prototype.hasOwnProperty.call(structs, type))
      return `${config.name}::${structModule(type)}::decode(bytes)`;
    return `sui::bcs::peel_${type === 'vector<u32>' ? 'vec_u32' : type}(bytes)`;
  };
  for (const [name, layout] of Object.entries(structs)) {
    const fields = Object.entries(layout);
    const members = fields.map(([field, type]) => `${field}: ${moveType(type)}`);
    const module = structModule(name);
    const source = `module ${config.name}::${module} {
        public struct ${name} has copy, drop, store { ${members.join(', ')} }

        public fun new(${members.join(', ')}): ${name} {
            ${name} { ${fields.map(([field]) => field).join(', ')} }
        }

        ${fields
          .map(
            ([field, type]) =>
              `public fun get_${field}(value: &${name}): ${moveType(type)} { value.${field} }`
          )
          .join('\n')}

        public fun encode(value: ${name}): vector<u8> { sui::bcs::to_bytes(&value) }

        public fun decode(bytes: &mut sui::bcs::BCS): ${name} {
            ${name} { ${fields.map(([field, type]) => `${field}: ${read(type)}`).join(', ')} }
        }
    }`;
    await formatAndWriteMove(source, path.join(dir, module + '.move'), 'generateStructs');
  }
}
