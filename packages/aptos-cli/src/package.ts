import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { AccountAddress } from '@0xobelisk/aptos-client';

export function compilePackage(
  cliName: string,
  packageDir: string,
  outputFile: string,
  namedAddresses: readonly { name: string; address: AccountAddress }[],
  options?: { skipFetchLatestGitDeps?: boolean; timeout?: number }
) {
  const output = resolve(outputFile);
  mkdirSync(dirname(output), { recursive: true });
  const addresses = namedAddresses.map(({ name, address }) => `${name}=${address}`).join(',');
  execFileSync(
    cliName,
    [
      'move',
      'build-publish-payload',
      '--json-output-file',
      output,
      '--package-dir',
      resolve(packageDir),
      ...(addresses ? ['--named-addresses', addresses] : []),
      ...(options?.skipFetchLatestGitDeps ? ['--skip-fetch-latest-git-deps'] : []),
      '--assume-yes'
    ],
    { timeout: options?.timeout, windowsHide: true }
  );
}

export function getPackageBytesToPublish(filePath: string): {
  metadataBytes: string;
  byteCode: string[];
} {
  const data = JSON.parse(readFileSync(filePath, 'utf8')) as {
    args?: { value?: unknown }[];
  };
  const metadataBytes = data.args?.[0]?.value;
  const byteCode = data.args?.[1]?.value;
  if (
    typeof metadataBytes !== 'string' ||
    !Array.isArray(byteCode) ||
    !byteCode.length ||
    byteCode.some((module) => typeof module !== 'string')
  ) {
    throw new Error('Invalid Aptos package publication payload');
  }
  return { metadataBytes, byteCode };
}
