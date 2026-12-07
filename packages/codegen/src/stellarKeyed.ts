import type { FieldType, StructuredResourceSchema, Structs } from '@0xobelisk/schema';
import type { Component } from './types';
import { stellarCodecs } from './stellarTypes';
import { billableLeaves, fixedBillingBytes } from './billing';

export function renderStellarKeyed(
  schema: StructuredResourceSchema,
  entry: Component,
  structs: Structs,
  billing: boolean
) {
  if (schema.global || entry.offchain || entry.reactive || entry.fungible || entry.listable)
    throw new Error('Stellar: unsupported keyed annotations at resources.' + schema.name);
  function rust(type: FieldType, name: string): string {
    if (typeof type === 'object') {
      if (
        [
          'Record',
          'Key',
          'Address',
          'Env',
          'String',
          'Symbol',
          'Vec',
          'Val',
          'U256',
          'Self',
          'Option'
        ].includes(name)
      )
        throw new Error('Stellar: reserved struct name ' + name);
      return name;
    }
    return stellarCodecs.get(type)!;
  }
  function fields(layout: [string, FieldType][], names: Record<string, string>) {
    return layout
      .map(([field, type]) => {
        if (!/^[A-Za-z_][A-Za-z_0-9]{0,25}$/.test(field))
          throw new Error('Invalid Stellar field ' + field);
        return '        pub field_' + field + ': ' + rust(type, names[field]) + ',';
      })
      .join('\n');
  }
  const record = fields(schema.fields, entry.fields);
  const types = new Map<string, string>();
  function find(type: FieldType, name: string) {
    if (typeof type !== 'object' || types.has(name)) return;
    types.set(name, fields(type.fields, structs[name]));
    for (const [field, child] of type.fields) find(child, structs[name][field]);
  }
  for (const [field, type] of schema.fields) find(type, entry.fields[field]);
  const keys = schema.keys!;
  const limits: string[] = [];
  function validate(type: FieldType, path: string, value: string) {
    if (typeof type === 'object') {
      for (const [name, child] of type.fields)
        validate(child, path + '.' + name, value + '.field_' + name);
      return;
    }
    const bound = schema.limits?.[path];
    if (type === 'u8')
      limits.push('            assert!(' + value + ' <= 255, "u8 field out of range");');
    if (type === 'vector<u32>' && bound?.maxItems !== undefined)
      limits.push(
        '            assert!(' +
          value +
          '.len() <= ' +
          bound.maxItems +
          ', "Dubhe vector out of range");'
      );
    if (type === 'String')
      limits.push(
        '            super::validate_string(&' +
          value +
          ', ' +
          (bound?.minBytes ?? 0) +
          ', ' +
          (bound?.maxBytes ?? 'u32::MAX') +
          ');'
      );
  }
  for (const [name, type] of schema.fields) validate(type, name, 'self.field_' + name);
  const keyFields = fields(keys, entry.fields);
  const keyInputs = keys
    .map(([field, type], i) => {
      const raw = 'values.get(' + i + ').expect("Missing Dubhe key field")';
      return (
        '                field_' +
        field +
        ': ' +
        rust(type, type) +
        '::try_from_val(env, &' +
        raw +
        ').expect("Invalid Dubhe key field"),'
      );
    })
    .join('\n');
  const keyValues = keys.map(([field]) => 'self.field_' + field + '.into_val(env)').join(', ');
  const keyChecks = keys
    .filter(([, type]) => type === 'u8')
    .map(
      ([field]) => '            assert!(self.field_' + field + ' <= 255, "u8 key out of range");'
    )
    .join('\n');
  const leaves = billing
    ? schema.fields.flatMap(([field]) =>
        billableLeaves(entry.fields[field], [`field_${field}`], structs)
      )
    : [];
  const bytes = (type: string, value: string) => {
    const size = fixedBillingBytes.get(type);
    if (size) return String(size);
    const width = type === 'String' ? 1 : 4;
    return `super::billing::length_size(${value}.len()) + ${width} * u64::from(${value}.len())`;
  };
  const partial = leaves
    .map(
      ({ type, path }) => `
        pub fn set_${path.join(
          '_'
        )}(env: &Env, owner: &Address, key: &Key, value: ${stellarCodecs.get(type)}) {
            let mut record = Self::load(env, owner, key).expect("Missing Dubhe record");
            let byte_count = ${bytes(type, 'value')};
            record.${path.join('.')} = value;
            record.write(env, owner, key, true, byte_count);
        }`
    )
    .join('\n');
  return `
pub mod resource_${schema.name} {
    #[allow(unused_imports)]
    use soroban_sdk::{contracttype, symbol_short, Address, Env, IntoVal, String, Symbol, TryFromVal, U256, Val, Vec};

${[...types]
  .map(
    ([name, body]) => `    #[contracttype(export = false)]
    #[derive(Clone)]
    pub struct ${name} {
${body}
    }`
  )
  .join('\n\n')}

    #[contracttype(export = false)]
    #[derive(Clone)]
    pub struct Record {
${record}
    }

    pub struct Key {
${keyFields}
    }

    impl Key {
        pub fn from_values(env: &Env, values: &Vec<Val>) -> Self {
            assert_eq!(values.len(), ${keys.length}, "Invalid Dubhe key arity");
            Self {
${keyInputs}
            }
        }

        pub fn values(&self, env: &Env) -> Vec<Val> {
${keyChecks}
            Vec::from_array(env, [${keyValues}])
        }

        fn storage_key(&self, env: &Env, owner: &Address) -> Vec<Val> {
            Vec::from_array(env, [
                symbol_short!("dubhe2").into_val(env),
                Symbol::new(env, "${schema.name}").into_val(env),
                owner.into_val(env),
                self.values(env).into_val(env),
            ])
        }
    }

    impl Record {
        pub fn load(env: &Env, owner: &Address, key: &Key) -> Option<Self> {
            env.storage().persistent().get(&key.storage_key(env, owner))
        }

        pub fn extend_ttl(env: &Env, owner: &Address, key: &Key, through: u32) {
            env.storage().persistent().extend_ttl(&key.storage_key(env, owner), through, through);
        }

        pub fn insert(&self, env: &Env, owner: &Address, key: &Key) {
            self.write(env, owner, key, false${billing ? ', self.billable_bytes()' : ''});
        }

        pub fn replace(&self, env: &Env, owner: &Address, key: &Key) {
            self.write(env, owner, key, true${billing ? ', self.billable_bytes()' : ''});
        }

        fn write(&self, env: &Env, owner: &Address, key: &Key, existing: bool${
          billing ? ', byte_count: u64' : ''
        }) {
            owner.require_auth();
            let storage = env.storage().persistent();
            let storage_key = key.storage_key(env, owner);
            assert_eq!(storage.has(&storage_key), existing, "Unexpected Dubhe record state");
${limits.join('\n')}
            ${billing ? 'super::billing::charge(env, owner, byte_count);' : ''}
            storage.set(&storage_key, self);
            self.emit_set(env, owner, key);
        }

        fn emit_set(&self, env: &Env, owner: &Address, key: &Key) {
            #[allow(deprecated)]
            env.events().publish(
                (symbol_short!("dubhe2"), Symbol::new(env, "${
                  schema.name
                }"), owner.clone(), symbol_short!("set")),
                (key.values(env), self.clone()),
            );
        }
${
  billing
    ? `
        fn billable_bytes(&self) -> u64 { ${leaves
          .map(({ type, path }) => bytes(type, ['self', ...path].join('.')))
          .join(' + ')} }
${partial}

        pub fn discard(env: &Env, owner: &Address, key: &Key) {
            owner.require_auth();
            let storage = env.storage().persistent();
            let source = key.storage_key(env, owner);
            assert!(storage.has(&source), "Missing source record");
            storage.remove(&source);
            #[allow(deprecated)]
            env.events().publish(
                (symbol_short!("dubhe2"), Symbol::new(env, "${
                  schema.name
                }"), owner.clone(), symbol_short!("delete")),
                key.values(env),
            );
        }`
    : ''
}
${
  entry.transferable
    ? `
        pub fn transfer(env: &Env, owner: &Address, key: &Key, recipient: &Address) {
            owner.require_auth();
            assert!(owner != recipient, "Cannot transfer to current owner");
            let storage = env.storage().persistent();
            let source = key.storage_key(env, owner);
            let destination = key.storage_key(env, recipient);
            assert!(!storage.has(&destination), "Destination record already exists");
            let record: Self = storage.get(&source).expect("Missing source record");
            ${billing ? 'super::billing::charge(env, owner, record.billable_bytes());' : ''}
            storage.remove(&source);
            storage.set(&destination, &record);
            #[allow(deprecated)]
            env.events().publish(
                (symbol_short!("dubhe2"), Symbol::new(env, "${
                  schema.name
                }"), owner.clone(), symbol_short!("delete")),
                key.values(env),
            );
            record.emit_set(env, recipient, key);
        }
`
    : ''
}
    }
}
`;
}
