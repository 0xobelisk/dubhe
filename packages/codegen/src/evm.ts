import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { billableLeaves } from './billing';
import { bytesFor, evmBilling } from './evmBilling';
import { checkAndUpdateLock } from './generateLock';
import type { Component, DubheConfig } from './types';
import { validateStructs } from './structs';

const solidityTypes = new Map([
  ['u8', 'uint8'],
  ['u32', 'uint32'],
  ['u64', 'uint64'],
  ['u128', 'uint128'],
  ['u256', 'uint256'],
  ['bool', 'bool'],
  ['address', 'address']
]);
type Field = { name: string; type: string; reference: boolean; schema: string };

function resolveField(
  name: string,
  type: string,
  structs: NonNullable<DubheConfig['structs']>
): Field {
  const scalar = solidityTypes.get(type);
  if (scalar) return { name, type: scalar, reference: false, schema: type };
  if (type === 'String') return { name, type: 'string', reference: true, schema: type };
  if (type === 'vector<u32>') return { name, type: 'uint32[]', reference: true, schema: type };
  if (Object.prototype.hasOwnProperty.call(structs, type))
    return { name, type, reference: true, schema: type };
  throw new Error(`EVM: unsupported type "${type}" for ${name}`);
}

const parameters = (fields: Field[], memory = false) =>
  fields
    .map(({ name, type, reference }) => `${type}${memory && reference ? ' memory' : ''} ${name}`)
    .join(', ');

function validateIdentifier(name: string, location: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`EVM: invalid identifier "${name}" in ${location}`);
  }
}

function renderKeyedResource(
  name: string,
  definition: Component,
  fields: Field[],
  structs: NonNullable<DubheConfig['structs']>,
  bill: boolean
) {
  const keys = (definition.keys ?? []).map((key) =>
    fields.find(({ name }) => name === `field_${key}`)
  );
  if (
    keys.some((key) => !key) ||
    new Set(keys).size !== keys.length ||
    keys.length === fields.length
  ) {
    throw new Error(`EVM: invalid resource keys at resources.${name}`);
  }
  const keyFields = keys as typeof fields;
  const values = fields.filter((field) => !keyFields.includes(field));
  const struct = `Resource_${name}`;
  const args = (list: typeof fields) => list.map(({ name }) => name).join(', ');
  if (keyFields.some(({ reference }) => reference))
    throw new Error(`EVM: resource keys must be scalar at resources.${name}`);
  const keyParams = parameters(keyFields);
  const keyArgs = args(keyFields);
  const valueArgs = args(values);
  const ownerParam = definition.global ? '' : 'address owner, ';
  const eventOwner = definition.global ? '' : 'address indexed owner, ';
  const ownerStorage = definition.global ? '' : '[owner]';
  const senderStorage = definition.global ? '' : '[msg.sender]';
  const senderEvent = definition.global ? '' : 'msg.sender, ';
  const keyHash = `keccak256(abi.encode(${keyArgs}))`;
  const sender = `store_${name}${senderStorage}[id]`;
  const recipient = `store_${name}[recipient][id]`;
  const charge = bill
    ? `_dubheCharge(${values
        .map(({ name, schema }) => bytesFor(schema, `record.${name}`, structs))
        .join(' + ')});`
    : '';
  const updateFields = bill
    ? values.flatMap(({ name: field, schema }) =>
        billableLeaves(schema, [field], structs).map(({ type, path }) => {
          const method = path.join('_');
          const member = path.join('.');
          return `

    function _dubhe_update_${name}_${method}(${keyParams}, ${parameters(
            [resolveField('value', type, structs)],
            true
          )}) internal {
        ${struct} storage record = store_${name}[msg.sender][${keyHash}];
        require(record.present, "Missing ${name}");
        _dubheCharge(${bytesFor(type, 'value', structs)});
        record.${member} = value;
        emit DubheSet_${name}(msg.sender, ${keyArgs}, ${values
            .map(({ name }) => `record.${name}`)
            .join(', ')});
    }`;
        })
      )
    : [];
  return `    struct ${struct} {
        bool present;
${values.map(({ name, type }) => `        ${type} ${name};`).join('\n')}
    }

    ${
      definition.global
        ? `mapping(bytes32 => ${struct})`
        : `mapping(address => mapping(bytes32 => ${struct}))`
    } private store_${name};
    event DubheSet_${name}(${eventOwner}${keyParams}, ${parameters(values)});
    event DubheDelete_${name}(${eventOwner}${keyParams});

    function get_${name}(${ownerParam}${keyParams}) public view returns (${struct} memory) {
        return store_${name}${ownerStorage}[${keyHash}];
    }

    function _set_${name}(${keyParams}, ${parameters(values, true)}) internal {
        ${
          definition.global
            ? `bytes32 id = ${keyHash};
        ${sender} = ${struct}(true, ${valueArgs});
        emit DubheSet_${name}(${keyArgs}, ${valueArgs});`
            : `_put_${name}(msg.sender, ${keyArgs}, ${struct}(true, ${valueArgs}));`
        }
    }${
      definition.global
        ? ''
        : `

    function _put_${name}(address owner, ${keyParams}, ${struct} memory record) internal {
        ${charge}
        store_${name}[owner][${keyHash}] = record;
        emit DubheSet_${name}(owner, ${keyArgs}, ${values
            .map(({ name }) => `record.${name}`)
            .join(', ')});
    }`
    }${updateFields.join('')}

    function _delete_${name}(${keyParams}) internal {
        bytes32 id = ${keyHash};
        require(${sender}.present, "Missing ${name}");
        delete ${sender};
        emit DubheDelete_${name}(${senderEvent}${keyArgs});
    }${
      definition.transferable
        ? `

    function _transfer_${name}(address recipient, ${keyParams}) internal {
        require(recipient != address(0) && recipient != msg.sender, "Invalid recipient");
        bytes32 id = ${keyHash};
        ${struct} memory record = ${sender};
        require(record.present && !${recipient}.present, "Cannot transfer ${name}");
        ${charge}
        delete ${sender};
        ${recipient} = record;
        emit DubheDelete_${name}(msg.sender, ${keyArgs});
        emit DubheSet_${name}(recipient, ${keyArgs}, ${values
            .map(({ name }) => `record.${name}`)
            .join(', ')});
    }`
        : ''
    }`;
}

function renderResource(
  name: string,
  resource: NonNullable<DubheConfig['resources']>[string],
  structs: NonNullable<DubheConfig['structs']>,
  bill: boolean
): string {
  validateIdentifier(name, 'resources');
  const definition: Component =
    typeof resource === 'string' ? { fields: { value: resource } } : resource;
  bill = bill && !definition.global;

  if (
    definition.offchain ||
    definition.reactive ||
    definition.fungible ||
    (definition.transferable && (definition.global || !definition.keys?.length)) ||
    definition.listable
  ) {
    throw new Error(`EVM: resource "${name}" uses unsupported keys or storage annotations`);
  }

  const fields = Object.entries(definition.fields).map(([field, type]) => {
    validateIdentifier(field, `resources.${name}.fields`);
    return resolveField(`field_${field}`, type, structs);
  });
  if (fields.length === 0) throw new Error(`EVM: resource "${name}" must have at least one field`);
  if (definition.keys?.length) return renderKeyedResource(name, definition, fields, structs, bill);

  const struct = `Resource_${name}`;
  const storage = definition.global
    ? `${struct} private store_${name};`
    : `mapping(address => ${struct}) private store_${name};`;
  const argument = definition.global ? '' : 'address owner';
  const values = fields.map((field) => field.name).join(', ');
  const viewStorage = definition.global ? `store_${name}` : `store_${name}[owner]`;
  const writeStorage = definition.global ? `store_${name}` : `store_${name}[msg.sender]`;
  const eventOwner = definition.global ? '' : 'address indexed owner, ';
  const callOwner = definition.global ? '' : 'msg.sender, ';

  return `    struct ${struct} {
        bool present;
${fields.map((field) => `        ${field.type} ${field.name};`).join('\n')}
    }

    ${storage}
    event DubheSet_${name}(${eventOwner}${parameters(fields)});

    function get_${name}(${argument}) public view returns (${struct} memory) {
        return ${viewStorage};
    }

    function _set_${name}(${parameters(fields, true)}) internal {
        ${
          bill
            ? `_dubheCharge(${fields
                .map(({ name, schema }) => bytesFor(schema, name, structs))
                .join(' + ')});`
            : ''
        }
        ${writeStorage} = ${struct}(true, ${values});
        emit DubheSet_${name}(${callOwner}${values});
    }`;
}

export async function codegenEvm(rootDir: string, config: DubheConfig): Promise<void> {
  validateIdentifier(config.name, 'name');
  validateStructs(config);
  const billing = config.billing?.mode === 'developer_pays';
  if (config.billing && !billing) throw new Error('EVM: unsupported billing mode');
  if (billing && Object.hasOwn(config.resources ?? {}, 'dubhe_billing'))
    throw new Error('EVM: dubhe_billing is reserved for protocol billing');
  for (const section of ['enums', 'objects', 'permits', 'scenes', 'errors'] as const) {
    if (Object.keys(config[section] ?? {}).length > 0) {
      throw new Error(`EVM: config section "${section}" is not supported yet`);
    }
  }

  const structs = config.structs ?? {};
  const layouts = Object.entries(structs).map(([name, fields]) => {
    const members = Object.entries(fields).map(([field, type]) => {
      const member = resolveField('field_' + field, type, structs);
      return `        ${member.type} ${member.name};`;
    });
    return `    struct ${name} {\n${members.join('\n')}\n    }`;
  });
  const resources = Object.entries(config.resources ?? {}).map(([name, resource]) =>
    renderResource(name, resource, structs, billing)
  );
  checkAndUpdateLock(rootDir, config);

  const projectDir = path.join(rootDir, 'evm', config.name);
  const sourceDir = path.join(projectDir, 'src', 'codegen');
  await mkdir(sourceDir, { recursive: true });
  await writeFile(
    path.join(sourceDir, 'DubheStorage.sol'),
    `// SPDX-License-Identifier: Apache-2.0
// Generated by Dubhe.
pragma solidity ^0.8.24;

abstract contract DubheStorage {
${[...layouts, ...resources, ...(billing ? [evmBilling] : [])].join('\n\n')}
}
`
  );
  await writeFile(path.join(projectDir, 'foundry.toml'), '[profile.default]\nsolc = "0.8.24"\n', {
    flag: 'wx'
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
}
