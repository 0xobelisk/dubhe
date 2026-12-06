import path from 'node:path';
import { loadConfig } from './config';
import type { DubheConfig } from './types';

export async function generateFromConfig(
  configPath: string,
  generate: (rootDir: string, config: DubheConfig) => Promise<void>
): Promise<void> {
  const config = (await loadConfig(configPath)) as DubheConfig | undefined;
  if (!config || typeof config !== 'object') {
    throw new Error('The config file must export a dubheConfig object');
  }

  await generate(path.dirname(configPath), config);
}
