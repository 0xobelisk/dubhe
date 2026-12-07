import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { compilePackage, getPackageBytesToPublish } from '@0xobelisk/aptos-cli/package';

export async function compileAptosApp(
  project: string,
  name: string,
  payer: Parameters<typeof compilePackage>[3][number]['address']
) {
  const framework = process.env.DUBHE_APTOS_FRAMEWORK_DIR;
  if (framework) {
    const manifest = path.join(project, 'Move.toml');
    const contents = await readFile(manifest, 'utf8');
    await writeFile(
      manifest,
      contents.replace(
        /\[dependencies\.AptosFramework\][\s\S]*$/,
        `[dependencies.AptosFramework]\nlocal = ${JSON.stringify(
          path.resolve(framework).replace(/\\/g, '/')
        )}\n`
      )
    );
  }
  const payload = path.join(project, 'build', 'publish.json');
  compilePackage(
    process.env.DUBHE_APTOS_BIN ?? 'aptos',
    project,
    payload,
    [{ name: name, address: payer }],
    { skipFetchLatestGitDeps: Boolean(framework), timeout: 240_000 }
  );
  return getPackageBytesToPublish(payload);
}
