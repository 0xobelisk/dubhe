import { createServer } from 'node:http';
import type { RecordQuery } from '../indexed/types';
import type { MultiChainIndex } from './store';

export function createIndexServer(index: MultiChainIndex) {
  return createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method !== 'GET' || url.pathname !== '/record') {
      response.writeHead(404).end();
      return;
    }

    const chain = url.searchParams.get('chain');
    const chainId = url.searchParams.get('chainId');
    const address = url.searchParams.get('address');
    const resource = url.searchParams.get('resource');
    const owner = url.searchParams.get('owner') ?? undefined;
    if (
      (chain !== 'sui' && chain !== 'evm' && chain !== 'solana') ||
      !chainId ||
      !address ||
      !resource
    ) {
      response.writeHead(400).end();
      return;
    }

    try {
      const query: RecordQuery = { chain, chainId, address, resource, owner };
      const row = index.getRecord(query);
      if (row === null) response.writeHead(404).end();
      else response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(row));
    } catch {
      response.writeHead(400).end();
    }
  });
}
