import { structuredResourceSchemas } from '@0xobelisk/schema';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkAndUpdateLock } from './generateLock';
import type { Component, DubheConfig } from './types';

import { renderStellarKeyed } from './stellarKeyed';
import { stellarCodecs as codecs } from './stellarTypes';
import { validateStructs } from './structs';
import { billingResource, fixedBillingBytes } from './billing';
import { stellarBilling } from './stellarBilling';

function renderResource(name: string, entry: string | Component, bill = false): string {
  const resource: Component = typeof entry === 'string' ? { fields: { value: entry } } : entry;
  if (
    !/^[a-z][a-z0-9_]{0,31}$/.test(name) ||
    resource.keys?.length ||
    resource.offchain ||
    resource.reactive ||
    resource.fungible ||
    resource.transferable ||
    resource.listable
  ) {
    throw new Error(`Stellar: unsupported resource name, keys or annotations at resources.${name}`);
  }
  const fields = Object.entries(resource.fields);
  if (!fields.length) throw new Error(`Stellar: resources.${name} has no fields`);
  for (const [field, type] of fields) {
    if (
      !/^[A-Za-z_][A-Za-z_0-9]{0,25}$/.test(field) ||
      !codecs.has(type) ||
      type === 'String' ||
      type === 'vector<u32>'
    ) {
      throw new Error(`Stellar: unsupported field at resources.${name}.fields.${field}`);
    }
  }
  const global = resource.global === true;
  const charge =
    bill && !global
      ? `owner.require_auth();
            super::billing::charge(env, owner, ${fields
              .map(([, type]) => fixedBillingBytes.get(type))
              .join(' + ')});`
      : '';
  const ownerArg = global ? '' : ', owner: &Address';
  const owner = global ? '' : ', owner';
  const resourceSymbol = `Symbol::new(env, "${name}")`;
  return `
pub mod resource_${name} {
    use soroban_sdk::{contracttype, symbol_short, Env, IntoVal, Symbol, Val, Vec${
      global && !fields.some(([, t]) => t === 'address') ? '' : ', Address'
    }${fields.some(([, t]) => t === 'u256') ? ', U256' : ''}};

    #[contracttype]
    #[derive(Clone)]
    pub struct Record {
${fields.map(([field, type]) => `        pub field_${field}: ${codecs.get(type)},`).join('\n')}
    }

    pub fn key(env: &Env${ownerArg}) -> Vec<Val> {
        Vec::from_array(env, [
            symbol_short!("dubhe").into_val(env),
            ${resourceSymbol}.into_val(env)${global ? '' : ',\n            owner.into_val(env)'}
        ])
    }

    impl Record {
        pub fn load(env: &Env${ownerArg}) -> Option<Self> {
            env.storage().persistent().get(&key(env${owner}))
        }

        pub fn save(&self, env: &Env${ownerArg}) {
${charge}
${fields
  .filter(([, type]) => type === 'u8')
  .map(
    ([field]) =>
      `            assert!(self.field_${field} <= u8::MAX as u32, "u8 field out of range");\n`
  )
  .join('')}            env.storage().persistent().set(&key(env${owner}), self);
            #[allow(deprecated)]
            env.events().publish((symbol_short!("dubhe"), ${resourceSymbol}${
    global ? '' : ', owner.clone()'
  }), self.clone());
        }
    }
}
`;
}

export async function codegenStellar(rootDir: string, config: DubheConfig): Promise<void> {
  const billing = config.billing?.mode === 'developer_pays';
  if (config.billing && !billing) throw new Error('Stellar: unsupported billing mode');
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(config.name)) throw new Error('Invalid Stellar project name');
  for (const section of ['enums', 'objects', 'permits', 'scenes', 'errors'] as const) {
    if (Object.keys(config[section] ?? {}).length) {
      throw new Error(`Stellar: config section "${section}" is not supported yet`);
    }
  }
  validateStructs(config);
  const resources = config.resources ?? {};
  if (billing && Object.hasOwn(resources, 'dubhe_billing'))
    throw new Error('Stellar: dubhe_billing is reserved for protocol billing');
  const structs = config.structs ?? {};
  const schemas = structuredResourceSchemas(resources, structs);
  const generated = schemas.map((schema) => {
    const entry = resources[schema.name];
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(schema.name))
      throw new Error('Invalid Stellar resource name');
    return schema.keys && typeof entry !== 'string'
      ? renderStellarKeyed(schema, entry, structs, billing)
      : renderResource(schema.name, entry, billing);
  });
  const keyed = schemas.some((schema) => schema.keys);
  const transferable = schemas.filter(({ name, keys }) => {
    const entry = resources[name];
    return keys && typeof entry !== 'string' && entry.transferable;
  });
  const keyedHelpers = keyed
    ? `
#[allow(dead_code)]
fn validate_string(value: &soroban_sdk::String, min: u32, max: u32) {
    assert!(value.len() >= min && value.len() <= max, "Dubhe string length out of range");
    assert!(value.to_bytes().iter().all(|byte| byte.is_ascii()), "Dubhe string must be ASCII");
}
`
    : '';
  const transfer = transferable.length
    ? `
pub fn transfer(
    env: &soroban_sdk::Env, resource: &soroban_sdk::Symbol, owner: &soroban_sdk::Address,
    key: &soroban_sdk::Vec<soroban_sdk::Val>, recipient: &soroban_sdk::Address,
) {
${transferable
  .map(
    ({ name }) => `    if resource == &soroban_sdk::Symbol::new(env, "${name}") {
        resource_${name}::Record::transfer(env, owner, &resource_${name}::Key::from_values(env, key), recipient);
        return;
    }`
  )
  .join('\n')}
    panic!("Dubhe resource is not transferable");
}
`
    : '';
  const starter =
    '#![no_std]\n\npub mod codegen;\n' +
    (transferable.length || billing
      ? `
use soroban_sdk::{contract, contractimpl, Address, Env${
          transferable.length ? ', Symbol, Val, Vec' : ''
        }};

#[contract]
pub struct Contract;

#[contractimpl]
impl Contract {
${
  billing
    ? `    pub fn __constructor(env: Env, sponsor: Address, treasury: Address, asset: Address, base: u64, byte: u64) {
        codegen::billing::initialize(&env, sponsor, treasury, asset, base, byte);
    }

    pub fn recharge(env: Env, sponsor: Address, amount: i128) {
        codegen::billing::recharge(&env, &sponsor, amount);
    }

    pub fn settle(env: Env, actor: Address) {
        codegen::billing::settle(&env, &actor);
    }

    pub fn refund(env: Env, sponsor: Address, amount: i128) {
        codegen::billing::refund(&env, &sponsor, amount);
    }`
    : ''
}
${
  transferable.length
    ? `
    pub fn dubhe_transfer(env: Env, resource: Symbol, owner: Address, key: Vec<Val>, recipient: Address) {
        codegen::transfer(&env, &resource, &owner, &key, &recipient);
    }`
    : ''
}
}
`
      : '');
  checkAndUpdateLock(rootDir, config);
  const project = path.join(rootDir, 'stellar', config.name);
  const src = path.join(project, 'src');
  await mkdir(src, { recursive: true });
  await writeFile(
    path.join(src, 'codegen.rs'),
    '// Generated by Dubhe. Do not edit.\n' +
      keyedHelpers +
      generated.join('') +
      transfer +
      (billing ? renderResource('dubhe_billing', billingResource) + stellarBilling : '')
  );
  const scaffolds = [
    [path.join(src, 'lib.rs'), starter],
    [
      path.join(project, 'Cargo.toml'),
      `[package]
name = "${config.name}"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[workspace]

[dependencies]
soroban-sdk = "=23.5.3"

[profile.release]
codegen-units = 1
lto = true
opt-level = "z"
panic = "abort"
strip = true
`
    ]
  ];
  for (const [filename, contents] of scaffolds) {
    await writeFile(filename, contents, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
}
