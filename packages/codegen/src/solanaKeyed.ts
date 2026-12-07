import {
  keyedRecordLayout,
  type FieldType,
  type StructuredResourceSchema,
  type Structs
} from '@0xobelisk/schema';
import type { Component } from './types';
import { billableLeaves } from './billing';

type Field = [string, string];

export function renderSolanaKeyed(
  schema: StructuredResourceSchema,
  definition: Component,
  structs: Structs,
  billing: boolean
): string {
  if (
    definition.global ||
    definition.offchain ||
    definition.reactive ||
    definition.fungible ||
    definition.listable
  )
    throw new Error(`Solana: unsupported keyed annotations at resources.${schema.name}`);
  const { keyBytes, payloadBytes } = keyedRecordLayout(schema);
  const rust = (type: string) => {
    if (type === 'address') return 'Pubkey';
    if (type === 'u256') return '[u8; 32]';
    if (type === 'vector<u32>') return 'Vec<u32>';
    return type;
  };
  // A struct may have different limits in different resource fields. Keep its
  // Rust type shared, but render decoding and validation inline for each use.
  const declarations = new Map<string, Field[]>();
  function visit(type: string) {
    if (!Object.prototype.hasOwnProperty.call(structs, type) || declarations.has(type)) return;
    if (
      [
        'Record',
        'Key',
        'Reader',
        'Slot',
        'String',
        'Pubkey',
        'ProgramError',
        'Vec',
        'Result',
        'Option',
        'AccountInfo',
        'ProgramResult',
        'Self'
      ].includes(type)
    )
      throw new Error(`Solana: reserved struct name ${type}`);
    const fields = Object.entries(structs[type]);
    declarations.set(type, fields);
    for (const [, child] of fields) visit(child);
  }
  const keys = schema.keys!;
  const fields: Field[] = schema.fields.map(([name]) => [name, definition.fields[name]]);
  for (const [, type] of fields) visit(type);
  const declaration = (name: string, fields: Field[]) => `pub struct ${name} {
${fields.map(([field, type]) => `    pub field_${field}: ${rust(type)},`).join('\n')}
}`;
  const byteSize = (type: string, value: string) => {
    if (type === 'String') return `super::billing::length_size(${value}.len()) + ${value}.len()`;
    if (type === 'vector<u32>')
      return `super::billing::length_size(${value}.len()) + 4 * ${value}.len()`;
    return `core::mem::size_of::<${rust(type)}>()`;
  };
  const leaves = billing
    ? fields.flatMap(([field, type]) => billableLeaves(type, [`field_${field}`], structs))
    : [];
  const partialSetters = leaves
    .map(
      ({ type, path }) => `
    pub fn set_${path.join(
      '_'
    )}<'a>(program: &Pubkey, payer: &AccountInfo<'a>, account: &AccountInfo<'a>,
        key: &Key, billing: &super::billing::Billing<'_, 'a>, value: ${rust(
          type
        )}) -> ProgramResult {
        let mut current = Self::load(program, account, payer.key, key)?.ok_or(ProgramError::UninitializedAccount)?;
        let byte_count = ${byteSize(type, 'value')};
        current.${path.join('.')} = value;
        billing.charge(program, payer, byte_count)?;
        Self::slot(payer.key, &key.encode()).replace(program, payer, account, &current.encode()?)
    }`
    )
    .join('\n');
  function read(type: FieldType, name: string, path: string): string {
    if (typeof type === 'object')
      return `${name} { ${type.fields
        .map(
          ([field, child]) =>
            `field_${field}: ${read(child, structs[name][field], path + '.' + field)}`
        )
        .join(', ')} }`;
    const limits = schema.limits?.[path];
    if (type === 'String') return `reader.ascii(${limits?.minBytes ?? 0}, ${limits!.maxBytes})?`;
    if (type === 'vector<u32>') return `reader.vector_u32(${limits!.maxItems})?`;
    if (type === 'address') return 'Pubkey::new_from_array(reader.fixed()?)';
    if (type === 'bool') return 'reader.boolean()?';
    if (type === 'u256') return 'reader.fixed()?';
    return `${type}::from_le_bytes(reader.fixed()?)`;
  }
  function write(type: FieldType, path: string, value: string): string {
    if (typeof type === 'object')
      return type.fields
        .map(([field, child]) => write(child, path + '.' + field, value + '.field_' + field))
        .join('\n        ');
    const limits = schema.limits?.[path];
    if (type === 'String')
      return `write_ascii(&mut output, &${value}, ${limits?.minBytes ?? 0}, ${limits!.maxBytes})?;`;
    if (type === 'vector<u32>')
      return `write_vector_u32(&mut output, &${value}, ${limits!.maxItems})?;`;
    if (type === 'address') return `output.extend_from_slice(${value}.as_ref());`;
    if (type === 'bool') return `output.push(u8::from(${value}));`;
    if (type === 'u256') return `output.extend_from_slice(&${value});`;
    return `output.extend_from_slice(&${value}.to_le_bytes());`;
  }
  function codec(
    name: string,
    entries: [string, FieldType][],
    size: string,
    returnType: string,
    result: string
  ) {
    const declared = (field: string) =>
      name === 'Key' ? keys.find(([key]) => key === field)![1] : definition.fields[field];
    return `    pub fn decode(bytes: &[u8]) -> Result<Self, ProgramError> {
        let mut reader = Reader::new(bytes);
        let value = Self {
${entries
  .map(([field, type]) => `            field_${field}: ${read(type, declared(field), field)},`)
  .join('\n')}
        };
        reader.finish()?;
        Ok(value)
    }

    pub fn encode(&self) -> ${returnType} {
        let mut output = Vec::with_capacity(${size});
        ${entries
          .map(([field, type]) => write(type, field, 'self.field_' + field))
          .join('\n        ')}
        ${result}
    }`;
  }
  return `// Generated by Dubhe. Do not edit.
use solana_program::{account_info::AccountInfo, entrypoint::ProgramResult, program_error::ProgramError, pubkey::Pubkey};
#[allow(unused_imports)]
use super::keyed_storage::{Reader, Slot, write_ascii, write_vector_u32};

pub const KEY_BYTES: usize = ${keyBytes};
const RESOURCE: &[u8] = b"${schema.name}";
const CAPACITY: usize = ${payloadBytes};

${[...declarations].map(([type, fields]) => declaration(type, fields)).join('\n\n')}
${declaration('Key', keys)}
${declaration('Record', fields)}

impl Key {
${codec('Key', keys, 'KEY_BYTES', '[u8; KEY_BYTES]', 'output.try_into().expect("fixed key width")')}
}

impl Record {
${codec('Record', schema.fields, 'CAPACITY', 'Result<Vec<u8>, ProgramError>', 'Ok(output)')}

    fn slot<'a>(owner: &'a Pubkey, key: &'a [u8; KEY_BYTES]) -> Slot<'a> {
        Slot { resource: RESOURCE, owner, key, capacity: CAPACITY }
    }

    pub fn load(program: &Pubkey, account: &AccountInfo, owner: &Pubkey, key: &Key) -> Result<Option<Self>, ProgramError> {
        Self::slot(owner, &key.encode()).load(program, account)?.map(|data| Self::decode(&data)).transpose()
    }

    pub fn insert<'a>(&self, program: &Pubkey, payer: &AccountInfo<'a>, account: &AccountInfo<'a>,
        system: &AccountInfo<'a>, key: &Key${
          billing ? ", billing: &super::billing::Billing<'_, 'a>" : ''
        }) -> ProgramResult {
        ${billing ? 'billing.charge(program, payer, self.billable_bytes())?;' : ''}
        Self::slot(payer.key, &key.encode()).insert(program, payer, account, system, &self.encode()?)
    }

    pub fn replace<'a>(&self, program: &Pubkey, payer: &AccountInfo<'a>, account: &AccountInfo<'a>, key: &Key${
      billing ? ", billing: &super::billing::Billing<'_, 'a>" : ''
    }) -> ProgramResult {
        ${billing ? 'billing.charge(program, payer, self.billable_bytes())?;' : ''}
        Self::slot(payer.key, &key.encode()).replace(program, payer, account, &self.encode()?)
    }
${
  billing
    ? `    fn billable_bytes(&self) -> usize { ${leaves
        .map(({ type, path }) => byteSize(type, ['self', ...path].join('.')))
        .join(' + ')} }

    pub fn discard(program: &Pubkey, payer: &AccountInfo, account: &AccountInfo, key: &Key) -> ProgramResult {
        Self::slot(payer.key, &key.encode()).discard(program, payer, account)
    }${partialSetters}`
    : ''
}
${
  definition.transferable
    ? `
    pub fn transfer<'a>(program: &Pubkey, payer: &AccountInfo<'a>, source: &AccountInfo<'a>,
        target: &AccountInfo<'a>, system: &AccountInfo<'a>, key: &Key, recipient: &Pubkey${
          billing ? ", billing: &super::billing::Billing<'_, 'a>" : ''
        }) -> ProgramResult {
        ${
          billing
            ? `let record = Self::load(program, source, payer.key, key)?.ok_or(ProgramError::UninitializedAccount)?;
        billing.charge(program, payer, record.billable_bytes())?;`
            : ''
        }
        Self::slot(payer.key, &key.encode()).transfer(program, payer, source, target, system, recipient)
    }`
    : ''
}
}
`;
}
