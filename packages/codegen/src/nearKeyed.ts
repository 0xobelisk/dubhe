import type { FieldType, StructuredResourceSchema, Structs } from '@0xobelisk/schema';
import type { Component } from './types';
import { billableLeaves, fixedBillingBytes } from './billing';

type Field = [string, FieldType];

export function renderNearKeyed(
  schema: StructuredResourceSchema,
  definition: Component,
  structs: Structs,
  billing: boolean
) {
  if (
    schema.global ||
    definition.offchain ||
    definition.reactive ||
    definition.fungible ||
    definition.listable
  )
    throw new Error('NEAR: unsupported keyed annotations at resources.' + schema.name);

  const declarations = new Map<string, Field[]>();
  function rust(type: FieldType, declared: string): string {
    if (typeof type === 'object') {
      if (
        [
          'Key',
          'Record',
          'AccountId',
          'Value',
          'BorshDeserialize',
          'BorshSerialize',
          'String',
          'Vec',
          'Option',
          'Result',
          'Self'
        ].includes(declared)
      )
        throw new Error('NEAR: reserved struct name ' + declared);
      declarations.set(declared, type.fields);
      return declared;
    }
    if (type === 'address') return 'AccountId';
    if (type === 'u256') return '[u8; 32]';
    if (type === 'vector<u32>') return 'Vec<u32>';
    return type;
  }

  function paths(fields: Field[], prefix: string) {
    return fields.map(([name, type]) => [name, type, prefix + name] as const);
  }

  function decode(type: Exclude<FieldType, object>, path: string, value: string): string {
    const limit = schema.limits?.[path];
    switch (type) {
      case 'String':
        return (
          'super::ascii(' +
          value +
          '.as_str().expect("Expected Dubhe string"), ' +
          (limit?.minBytes ?? 0) +
          ', ' +
          (limit?.maxBytes ?? 'usize::MAX') +
          ').to_owned()'
        );
      case 'vector<u32>':
        return (
          'super::vector(' +
          value +
          '.as_array().expect("Expected Dubhe vector"), ' +
          (limit?.maxItems ?? 'usize::MAX') +
          ').iter().map(super::number::<u32>).collect()'
        );
      case 'bool':
        return value + '.as_bool().expect("Expected Dubhe boolean")';
      case 'address':
        return (
          value +
          '.as_str().expect("Expected Dubhe address").parse().expect("Invalid Dubhe address")'
        );
      case 'u256':
        return 'super::uint256(&' + value + ')';
      default:
        return 'super::number(&' + value + ')';
    }
  }

  function read(type: FieldType, declared: string, path: string, value: string): string {
    if (typeof type !== 'object') return decode(type, path, value);
    const fields = 'let fields = super::object(&' + value + ', ' + type.fields.length + ');';
    return (
      '{ ' +
      fields +
      ' ' +
      declared +
      ' { ' +
      paths(type.fields, path + '.')
        .map(
          ([name, child, at]) =>
            'field_' +
            name +
            ': ' +
            read(child, structs[declared][name], at, 'fields[' + JSON.stringify(name) + ']')
        )
        .join(', ') +
      ' } }'
    );
  }

  function encode(type: FieldType, path: string, value: string): string {
    if (typeof type === 'object')
      return (
        'json!({' +
        paths(type.fields, path + '.')
          .map(
            ([name, child, at]) =>
              JSON.stringify(name) + ': ' + encode(child, at, value + '.field_' + name)
          )
          .join(', ') +
        '})'
      );
    const limit = schema.limits?.[path];
    switch (type) {
      case 'String':
        return (
          'super::ascii(&' +
          value +
          ', ' +
          (limit?.minBytes ?? 0) +
          ', ' +
          (limit?.maxBytes ?? 'usize::MAX') +
          ')'
        );
      case 'vector<u32>':
        return (
          'super::vector(&' +
          value +
          ', ' +
          (limit?.maxItems ?? 'usize::MAX') +
          ').iter().map(u32::to_string).collect::<Vec<_>>()'
        );
      case 'bool':
        return value;
      case 'address':
        return '&' + value;
      case 'u256':
        return 'super::decimal(&' + value + ')';
      default:
        return value + '.to_string()';
    }
  }

  const keys = schema.keys!;
  const declaration = (name: string, fields: Field[], types: Record<string, string>) =>
    [
      '#[derive(BorshDeserialize, BorshSerialize)]',
      '#[borsh(crate = "near_sdk::borsh")]',
      'pub struct ' + name + ' {',
      ...fields.map(
        ([field, type]) => '    pub field_' + field + ': ' + rust(type, types[field]) + ','
      ),
      '}'
    ].join('\n');
  const key = declaration('Key', keys, definition.fields);
  const record = declaration('Record', schema.fields, definition.fields);
  const nested = [];
  for (const [name, fields] of declarations) nested.push(declaration(name, fields, structs[name]));
  const keyInput = paths(keys, '')
    .map(
      ([name, type, path], index) =>
        '            field_' +
        name +
        ': ' +
        read(type, definition.fields[name], path, 'values[' + index + ']') +
        ','
    )
    .join('\n');
  const keyOutput = paths(keys, '')
    .map(([name, type, path]) => encode(type, path, 'self.field_' + name))
    .join(', ');
  const input = paths(schema.fields, '')
    .map(
      ([name, type, path]) =>
        '            field_' +
        name +
        ': ' +
        read(type, definition.fields[name], path, 'fields[' + JSON.stringify(name) + ']') +
        ','
    )
    .join('\n');
  const output = paths(schema.fields, '')
    .map(
      ([name, type, path]) =>
        '            ' +
        JSON.stringify(name) +
        ': ' +
        encode(type, path, 'self.field_' + name) +
        ','
    )
    .join('\n');
  const leaves = billing
    ? schema.fields.flatMap(([field]) =>
        billableLeaves(definition.fields[field], [`field_${field}`], structs)
      )
    : [];
  const byteSize = (type: string, value: string) => {
    if (type === 'address')
      return `super::billing::length_size(${value}.as_str().len()) + ${value}.as_str().len()`;
    if (type === 'String') return `super::billing::length_size(${value}.len()) + ${value}.len()`;
    if (type === 'vector<u32>')
      return `super::billing::length_size(${value}.len()) + 4 * ${value}.len()`;
    return String(fixedBillingBytes.get(type));
  };
  const partial = leaves
    .map(
      ({ type, path }) => `
        pub fn set_${path.join('_')}(key: &Key, value: ${rust(type, type)}) {
            let mut record = Self::load(&env::predecessor_account_id(), key).expect("Missing Dubhe record");
            let byte_count = ${byteSize(type, 'value')};
            record.${path.join('.')} = value;
            // Revalidate textual and vector field bounds after an update.
            let record = Self::from_value(&record.value());
            record.write(key, true, byte_count);
        }`
    )
    .join('\n');

  return `
pub mod resource_${schema.name} {
    use near_sdk::{borsh::{self, BorshDeserialize, BorshSerialize}, env, AccountId};
    use near_sdk::serde_json::{json, Value};

    const RESOURCE: &str = "${schema.name}";

${[key, record, ...nested]
  .map((item) =>
    item
      .split('\n')
      .map((line) => '    ' + line)
      .join('\n')
  )
  .join('\n\n')}

    impl Key {
        pub fn from_values(values: &[Value]) -> Self {
            assert_eq!(values.len(), ${keys.length}, "Invalid Dubhe key arity");
            Self {
${keyInput}
            }
        }

        fn value(&self) -> Value { json!([${keyOutput}]) }

        fn storage_key(&self, owner: &AccountId) -> Vec<u8> {
            let mut storage = b"dubhe:v2:".to_vec();
            storage.extend(borsh::to_vec(&(RESOURCE, owner, self)).expect("Serialize Dubhe key"));
            storage
        }
    }

    impl Record {
        pub fn from_value(value: &Value) -> Self {
            let fields = super::object(value, ${schema.fields.length});
            Self {
${input}
            }
        }

        pub fn value(&self) -> Value { json!({
${output}
        }) }

        pub fn load(owner: &AccountId, key: &Key) -> Option<Self> {
            env::storage_read(&key.storage_key(owner)).map(|bytes| {
                borsh::from_slice(&bytes).expect("Invalid Dubhe record")
            })
        }

        pub fn insert(&self, key: &Key) { self.write(key, false${
          billing ? ', self.billable_bytes()' : ''
        }); }
        pub fn replace(&self, key: &Key) { self.write(key, true${
          billing ? ', self.billable_bytes()' : ''
        }); }

        fn write(&self, key: &Key, existing: bool${billing ? ', byte_count: usize' : ''}) {
            let owner = env::predecessor_account_id();
            let storage = key.storage_key(&owner);
            assert_eq!(env::storage_has_key(&storage), existing, "Unexpected Dubhe record state");
            let value = self.value();
            ${billing ? 'super::billing::charge(&owner, byte_count);' : ''}
            env::storage_write(&storage, &borsh::to_vec(self).expect("Serialize Dubhe record"));
            super::emit_keyed(RESOURCE, &owner, key.value(), Some(value));
        }
${
  billing
    ? `
        fn billable_bytes(&self) -> usize { ${leaves
          .map(({ type, path }) => byteSize(type, ['self', ...path].join('.')))
          .join(' + ')} }
${partial}

        pub fn discard(key: &Key) {
            let owner = env::predecessor_account_id();
            assert!(env::storage_remove(&key.storage_key(&owner)), "Missing Dubhe record");
            super::emit_keyed(RESOURCE, &owner, key.value(), None);
        }`
    : ''
}
${
  definition.transferable
    ? `
        pub fn transfer(key: &Key, recipient: &AccountId) {
            let owner = env::predecessor_account_id();
            assert_ne!(&owner, recipient, "Cannot transfer to current owner");
            let source = key.storage_key(&owner);
            let target = key.storage_key(recipient);
            assert!(!env::storage_has_key(&target), "Destination record already exists");
            let bytes = env::storage_read(&source).expect("Missing source record");
            let record: Self = borsh::from_slice(&bytes).expect("Invalid Dubhe record");
            ${billing ? 'super::billing::charge(&owner, record.billable_bytes());' : ''}
            let value = record.value();
            env::storage_remove(&source);
            env::storage_write(&target, &bytes);
            super::emit_keyed(RESOURCE, &owner, key.value(), None);
            super::emit_keyed(RESOURCE, recipient, key.value(), Some(value));
        }
`
    : ''
}
    }
}
`;
}

export const nearKeyedHelpers = `
fn object(value: &Value, size: usize) -> &near_sdk::serde_json::Map<String, Value> {
    let fields = value.as_object().expect("Expected Dubhe object");
    assert_eq!(fields.len(), size, "Unexpected Dubhe fields");
    fields
}

fn ascii(value: &str, min: usize, max: usize) -> &str {
    assert!(value.is_ascii() && value.len() >= min && value.len() <= max, "Invalid Dubhe string");
    value
}

fn vector<T>(values: &[T], max: usize) -> &[T] {
    assert!(values.len() <= max, "Invalid Dubhe vector");
    values
}

fn digits(value: &Value) -> &str {
    let text = value.as_str().expect("Expected Dubhe decimal string");
    assert!(!text.is_empty() && text.len() <= 78 && (text.len() == 1 || !text.starts_with('0'))
        && text.bytes().all(|byte| byte.is_ascii_digit()), "Invalid Dubhe unsigned integer");
    text
}

fn number<T: std::str::FromStr>(value: &Value) -> T {
    digits(value).parse().unwrap_or_else(|_| env::panic_str("Dubhe integer out of range"))
}

fn uint256(value: &Value) -> [u8; 32] {
    let mut bytes = [0; 32];
    for digit in digits(value).bytes() {
        let mut carry = u16::from(digit - b'0');
        for byte in &mut bytes {
            carry += u16::from(*byte) * 10;
            *byte = carry as u8;
            carry >>= 8;
        }
        assert_eq!(carry, 0, "Dubhe u256 out of range");
    }
    bytes
}

fn emit_keyed(resource: &str, owner: &AccountId, key: Value, value: Option<Value>) {
    let mut record = json!({ "resource": resource, "owner": owner, "key": key });
    let event = if let Some(value) = value {
        record["value"] = value;
        "record_set"
    } else {
        "record_delete"
    };
    env::log_str(&format!("EVENT_JSON:{}", json!({
        "standard": "dubhe",
        "version": "2.0.0",
        "event": event,
        "data": [record]
    })));
}
`;
