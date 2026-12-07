import { mkdir, writeFile } from 'node:fs/promises';
import { structuredResourceSchemas } from '@0xobelisk/schema';
import path from 'node:path';
import { checkAndUpdateLock } from './generateLock';
import type { Component, DubheConfig } from './types';
import { storageProgram } from './solanaStorage';
import { keyedStorageProgram } from './solanaKeyedStorage';
import { renderSolanaKeyed } from './solanaKeyed';
import { solanaBilling } from './solanaBilling';
import { validateStructs } from './structs';

const fieldTypes = {
  u8: ['u8', 1],
  u32: ['u32', 4],
  u64: ['u64', 8],
  u128: ['u128', 16],
  u256: ['[u8; 32]', 32],
  bool: ['bool', 1],
  address: ['Pubkey', 32]
} as const;
type FieldType = keyof typeof fieldTypes;

function renderResource(name: string, entry: string | Component, bill: boolean): string {
  const resource: Component = typeof entry === 'string' ? { fields: { value: entry } } : entry;
  bill = bill && !resource.global;
  if (
    !/^[a-z][a-z0-9_]{0,30}$/.test(name) ||
    resource.keys?.length ||
    resource.offchain ||
    resource.reactive ||
    resource.fungible ||
    resource.transferable ||
    resource.listable
  ) {
    throw new Error(`Solana: unsupported resource name, keys or annotations at resources.${name}`);
  }
  let size = 0;
  const fields = Object.entries(resource.fields).map(([field, type]) => {
    if (
      !/^[A-Za-z_][A-Za-z_0-9]*$/.test(field) ||
      !Object.prototype.hasOwnProperty.call(fieldTypes, type)
    ) {
      throw new Error(`Solana: unsupported field at resources.${name}.fields.${field}`);
    }
    const [rust, width] = fieldTypes[type as FieldType];
    const offset = size;
    size += width;
    const slice = `data[${offset}..${size}]`;
    const array = `${slice}.try_into().map_err(|_| ProgramError::InvalidAccountData)?`;
    const decode =
      type === 'bool'
        ? `match data[${offset}] {
                0 => false,
                1 => true,
                _ => return Err(ProgramError::InvalidAccountData),
            }`
        : type === 'address'
        ? `Pubkey::new_from_array(${array})`
        : type === 'u256'
        ? array
        : `${rust}::from_le_bytes(${array})`;
    const value = `self.field_${field}`;
    const encode =
      type === 'bool'
        ? `&[u8::from(${value})]`
        : type === 'address'
        ? `${value}.as_ref()`
        : type === 'u256'
        ? `&${value}`
        : `&${value}.to_le_bytes()`;
    return { name: `field_${field}`, rust, slice, decode, encode };
  });
  if (!fields.length) throw new Error(`Solana: resources.${name} has no fields`);

  const ownerRead = resource.global ? 'b""' : 'owner.as_ref()';
  return `use solana_program::{account_info::AccountInfo, program_error::ProgramError, pubkey::Pubkey};

const RESOURCE: &[u8] = b"${name}";
const SIZE: usize = ${size};

pub struct Record {
${fields.map((field) => `    pub ${field.name}: ${field.rust},`).join('\n')}
}

impl Record {
    pub fn load(program: &Pubkey, account: &AccountInfo${
      resource.global ? '' : ', owner: &Pubkey'
    }) -> Result<Option<Self>, ProgramError> {
        super::storage::assert_record(program, account, RESOURCE, ${ownerRead})?;
        if account.owner == &solana_program::system_program::id() && account.data_is_empty() {
            return Ok(None);
        }
        if account.owner != program || account.data_len() != SIZE {
            return Err(ProgramError::InvalidAccountData);
        }
        let data = account.try_borrow_data()?;
        Ok(Some(Self {
${fields.map((field) => `            ${field.name}: ${field.decode},`).join('\n')}
        }))
    }

    pub fn save<'a>(&self, program: &Pubkey, payer: &AccountInfo<'a>, account: &AccountInfo<'a>, system: &AccountInfo<'a>${
      bill ? ", billing: &super::billing::Billing<'_, 'a>" : ''
    }) -> Result<(), ProgramError> {
        let mut data = [0; SIZE];
${fields.map((field) => `        ${field.slice}.copy_from_slice(${field.encode});`).join('\n')}
        ${bill ? 'billing.charge(program, payer, SIZE)?;' : ''}
        super::storage::write(program, payer, account, system, RESOURCE, ${
          resource.global ? 'b""' : 'payer.key.as_ref()'
        }, &data)
    }
}
`;
}

async function writeStarter(filename: string, contents: string) {
  await writeFile(filename, contents, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}

export async function codegenSolana(rootDir: string, config: DubheConfig): Promise<void> {
  const billing = config.billing?.mode === 'developer_pays';
  if (config.billing && !billing) throw new Error('Solana: unsupported billing mode');
  if (!/^[a-z][a-z0-9_]{0,30}$/.test(config.name)) throw new Error('Invalid Solana project name');
  validateStructs(config);
  for (const section of ['enums', 'objects', 'permits', 'scenes', 'errors'] as const) {
    if (Object.keys(config[section] ?? {}).length) {
      throw new Error(`Solana: config section "${section}" is not supported yet`);
    }
  }
  const configured = config.resources ?? {};
  if (
    billing &&
    ['dubhe_billing', 'dubhe_billing_config'].some((name) => Object.hasOwn(configured, name))
  )
    throw new Error('Solana: billing resource names are reserved');
  const schemas = structuredResourceSchemas(configured, config.structs);
  const keyed = schemas.some((schema) => schema.keys);
  const legacy = billing || schemas.some((schema) => !schema.keys);
  const resources = schemas.map((schema) => {
    const { name } = schema;
    const resource = configured[name];
    if (!/^[a-z][a-z0-9_]{0,30}$/.test(name))
      throw new Error(`Invalid Solana resource name: ${name}`);
    return [
      name,
      schema.keys && typeof resource !== 'string'
        ? renderSolanaKeyed(schema, resource, config.structs ?? {}, billing)
        : renderResource(name, resource, billing)
    ] as const;
  });
  checkAndUpdateLock(rootDir, config);

  const projectDir = path.join(rootDir, 'solana', config.name);
  const srcDir = path.join(projectDir, 'src');
  const outputDir = path.join(srcDir, 'codegen');
  await mkdir(outputDir, { recursive: true });
  await writeFile(
    path.join(outputDir, 'mod.rs'),
    '// Generated by Dubhe. Do not edit.\n' +
      (legacy ? 'mod storage;\n' : '') +
      (keyed ? 'mod keyed_storage;\n' : '') +
      (billing ? 'pub mod billing;\n' : '') +
      resources
        .map(([name]) => `#[path = "resource_${name}.rs"]\npub mod resource_${name};\n`)
        .join('')
  );
  if (legacy) await writeFile(path.join(outputDir, 'storage.rs'), storageProgram);
  if (keyed) await writeFile(path.join(outputDir, 'keyed_storage.rs'), keyedStorageProgram);
  if (billing) await writeFile(path.join(outputDir, 'billing.rs'), solanaBilling);
  for (const [name, resource] of resources) {
    await writeFile(path.join(outputDir, `resource_${name}.rs`), resource);
  }
  await writeStarter(
    path.join(srcDir, 'lib.rs'),
    billing
      ? `pub mod codegen;

use solana_program::{account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, pubkey::Pubkey};

entrypoint!(process_instruction);

fn process_instruction(program: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    codegen::billing::Billing::dispatch(program, accounts, data)
}
`
      : 'pub mod codegen;\n'
  );
  await writeStarter(
    path.join(projectDir, 'Cargo.toml'),
    `[package]
name = "${config.name}"
version = "0.1.0"
edition = "2021"
rust-version = "1.84"

[lib]
crate-type = ["cdylib", "lib"]

[workspace]

[dependencies]
solana-program = "=2.1.21"
`
  );
}
