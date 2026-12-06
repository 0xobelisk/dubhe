import { expect, it } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { codegen, codegenEvm, generateFromConfig } from '@0xobelisk/sui-common';
import { dubheConfig } from '../../counter.config';

it('generates Sui and EVM Counter projects from one config', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dubhe-counter-'));
  try {
    const configPath = path.join(root, 'dubhe.config.ts');
    await writeFile(configPath, `export const dubheConfig = ${JSON.stringify(dubheConfig)};`);

    await generateFromConfig(configPath, (rootDir, config) => codegen(rootDir, config, 'localnet'));
    await generateFromConfig(configPath, codegenEvm);

    const moveResource = path.join(
      root,
      'src',
      'counter',
      'sources',
      'codegen',
      'resources',
      'value.move'
    );
    const solidityResource = path.join(
      root,
      'evm',
      'counter',
      'src',
      'codegen',
      'DubheStorage.sol'
    );
    const move = await readFile(moveResource, 'utf8');
    const solidity = await readFile(solidityResource, 'utf8');
    expect(move).toContain('module counter::value');
    expect(move).toContain('u32');
    expect(solidity).toContain('mapping(address => Resource_value)');
    expect(solidity).toContain('uint32 field_value');
    expect(solidity).toContain('store_value[msg.sender]');
    expect((await readdir(root)).sort()).toEqual([
      'counter.lock.json',
      'dubhe.config.ts',
      'evm',
      'src'
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects unsupported EVM config before writing generated files', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'dubhe-evm-'));
  try {
    await expect(
      codegenEvm(root, { ...dubheConfig, resources: { unsupported: 'vector<u8>' } })
    ).rejects.toThrow('resources.unsupported.fields.value');
    expect((await readdir(root)).sort()).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
