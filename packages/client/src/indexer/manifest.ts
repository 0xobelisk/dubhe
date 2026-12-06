import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { parseDeploymentManifest, type DeploymentManifest } from '../deployment';

export async function readDeploymentManifest(filename: string): Promise<DeploymentManifest> {
  return parseDeploymentManifest(JSON.parse(await readFile(filename, 'utf8')));
}

export async function writeDeploymentManifest(
  filename: string,
  manifest: DeploymentManifest
): Promise<void> {
  const contents = JSON.stringify(parseDeploymentManifest(manifest), null, 2) + '\n';
  const temporary = filename + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, contents, { flag: 'wx' });
    await rename(temporary, filename);
  } finally {
    await rm(temporary, { force: true });
  }
}
