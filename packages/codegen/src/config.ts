import { findUp } from 'find-up';
import path from 'node:path';
import esbuild from 'esbuild';
import { NotInsideProjectError } from './errors';
import { rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { DubheConfig } from './types';
import { validateConfigErrors } from './validateConfig';

// In order of preference files are checked.
const configFiles = ['dubhe.config.js', 'dubhe.config.mjs', 'dubhe.config.ts', 'dubhe.config.mts'];

export async function loadConfig(configPath?: string): Promise<unknown> {
  const resolvedConfigPath =
    configPath === undefined ? await findUp(configFiles) : path.resolve(configPath);
  if (resolvedConfigPath === undefined) {
    throw new NotInsideProjectError();
  }

  // Keep the compiled config beside the original so external imports resolve from the project.
  const compiledPath = path.join(
    path.dirname(resolvedConfigPath),
    `.dubhe-config-${randomUUID()}.mjs`
  );
  try {
    await esbuild.build({
      entryPoints: [resolvedConfigPath],
      format: 'esm',
      outfile: compiledPath,
      platform: 'node',
      bundle: true,
      packages: 'external'
    });
    return (await import(pathToFileURL(compiledPath).href)).dubheConfig;
  } finally {
    await rm(compiledPath, { force: true });
  }
}

export function defineConfig(config: DubheConfig): DubheConfig {
  validateConfigErrors(config);
  return config;
}
