import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDeploymentManifest, getDeployment } from '@0xobelisk/client/deployment';
import {
  MultiChainIndex,
  readDeploymentManifest,
  writeDeploymentManifest
} from '@0xobelisk/client/indexer';
import { expect, it } from 'vitest';
import { dubheConfig } from '../../counter.config';
import { prepareStellar, verifyStellarArchive } from './stellar-counter';

it.runIf(process.env.DUBHE_STELLAR_ARCHIVE_E2E === '1')(
  'restores archived Stellar Counter data without changing its indexed value',
  async () => {
    const endpoint = new URL(process.env.DUBHE_STELLAR_RPC ?? 'http://127.0.0.1:8000/rpc');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)) {
      throw new Error(
        'The Stellar archive fixture needs a local network with a short persistent TTL'
      );
    }
    const temp = await mkdtemp(path.join(tmpdir(), 'dubhe-stellar-archive-'));
    const db = path.join(temp, 'index.sqlite');
    let index = new MultiChainIndex(db);
    try {
      const root = path.resolve(__dirname, '../..');
      const stellar = await prepareStellar(root, temp);
      const filename = path.join(temp, 'dubhe.deployments.json');
      await writeDeploymentManifest(
        filename,
        createDeploymentManifest(dubheConfig.name, dubheConfig.resources!, [stellar.deployment])
      );
      const manifest = await readDeploymentManifest(filename);
      const entry = getDeployment(manifest, 'stellar', stellar.deployment.chainId);
      const first = await stellar.inc(entry);
      const source = stellar.source(entry);
      expect((await index.sync(source)).indexed).toBe(1);
      const query = { ...entry, resource: 'value', owner: stellar.owner };
      expect(index.getRecord(query)).toMatchObject({
        value: { value: '1' },
        height: first.ledger.toString(),
        transaction: first.transaction
      });
      const { archivedAfter, restoredAt, transaction } = await verifyStellarArchive(
        stellar,
        index,
        { resource: 'value', value: { value: '1' } }
      );
      index.close();
      index = new MultiChainIndex(db);
      expect((await index.sync(source)).indexed).toBe(0);
      expect(index.getRecord(query)?.value).toEqual({ value: '1' });
      console.info(
        `Stellar record expired after ledger ${archivedAfter}; restored in ledger ${restoredAt} by ${transaction}`
      );
    } finally {
      index.close();
      await rm(temp, { recursive: true, force: true });
    }
  },
  660_000
);
