import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Dubhe } from '@0xobelisk/aptos-client';
import { compilePackage, getPackageBytesToPublish } from '@0xobelisk/aptos-cli/package';
import { createClient } from '@0xobelisk/client/aptos';
import type { AptosDeployment } from '@0xobelisk/client/deployment';
import { createAptosSource } from '@0xobelisk/client/indexer';
import { codegenAptos } from '@0xobelisk/sui-common';
import { dubheConfig } from '../../counter.config';

export async function prepareAptos(
  root: string,
  temp: string,
  indexUrl: string,
  rpc: string,
  faucet: string
) {
  const sdk = new Dubhe({
    networkType: 'localnet',
    fullnodeUrls: [rpc.replace(/\/$/, '')],
    faucetUrl: faucet.replace(/\/$/, '')
  });
  const { chain_id } = await sdk.client().getLedgerInfo();
  if (chain_id === 1 || chain_id === 2) {
    throw new Error('The Aptos fixture only deploys to a local network');
  }
  const chainId = String(chain_id);
  const payer = sdk.getAddress();
  await sdk.requestFaucet(payer, 1_000_000_000);

  const project = path.join(temp, 'aptos', dubheConfig.name);
  await cp(
    path.join(root, 'aptos/counter/sources/counter.move'),
    path.join(project, 'sources/counter.move')
  );
  await codegenAptos(temp, dubheConfig);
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
    [{ name: dubheConfig.name, address: payer }],
    { skipFetchLatestGitDeps: Boolean(framework), timeout: 240_000 }
  );
  const { metadataBytes, byteCode } = getPackageBytesToPublish(payload);
  const resources = dubheConfig.resources!;
  const client = createClient({ sdk, chainId, resources, indexUrl });
  const publication = await client.deploy(metadataBytes, byteCode);
  return {
    owner: publication.address,
    deployment: {
      chain: 'aptos',
      chainId,
      address: publication.address,
      transaction: publication.transaction,
      startHeight: publication.version.toString()
    } satisfies AptosDeployment,
    contract: (entry: AptosDeployment) => client.contract(entry.address),
    source: (entry: AptosDeployment) =>
      createAptosSource({
        client: sdk.aptosInteractor,
        chainId: entry.chainId,
        address: entry.address,
        fromVersion: BigInt(entry.startHeight),
        resources
      })
  };
}
