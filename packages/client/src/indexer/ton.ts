import { Address, Cell } from '@ton/core';
import { Buffer } from 'buffer';
import { counterResource, counterValue, u64 } from '../indexed/counter';
import type { RpcRequest } from '../indexed/rpc';
import { normalizeDeployment, type Resources } from '../indexed/types';
import { TON_RECORD } from '../ton';
import type { EventSource, IndexedEvent } from './store';

type TonMessage = {
  hash?: string;
  created_lt?: string | null;
  source?: string | null;
  destination?: string | null;
  bounced?: boolean;
  message_content?: { body?: string };
};

interface TonTransaction {
  account: string;
  hash: string;
  lt: string;
  prev_trans_lt: string;
  mc_block_seqno: number;
  emulated?: boolean;
  in_msg?: TonMessage;
  out_msgs: TonMessage[];
  description: {
    aborted: boolean;
    compute_ph?: { success?: boolean };
    action?: { success?: boolean };
  };
}

export interface TonHistory {
  finalizedHead(): Promise<{ chainId: string; seqno: number }>;
  transactions(address: string, from: bigint, limit: number): Promise<TonTransaction[]>;
}

function rawHash(hash: string): string {
  if (/^[0-9a-f]{64}$/i.test(hash)) return hash.toLowerCase();
  const decoded = Buffer.from(hash, 'base64');
  if (decoded.length !== 32) throw new Error('Invalid TON hash');
  return decoded.toString('hex');
}

export function createTonCenterHistory(config: {
  rpc: RpcRequest;
  apiV3: string;
  apiKey?: string;
  request?: typeof fetch;
}): TonHistory {
  const request = config.request ?? fetch;
  return {
    async finalizedHead() {
      const head = await config.rpc<{ init: { root_hash: string }; last: { seqno: number } }>(
        'getMasterchainInfo',
        {}
      );
      return { chainId: rawHash(head.init.root_hash), seqno: head.last.seqno };
    },
    async transactions(address, from, limit) {
      const url = new URL(config.apiV3.replace(/\/+$/, '') + '/transactions');
      url.search = new URLSearchParams({
        account: address,
        start_lt: from.toString(),
        limit: limit.toString(),
        sort: 'asc'
      }).toString();
      const response = await request(url, {
        headers: config.apiKey ? { 'X-API-Key': config.apiKey } : undefined,
        signal: AbortSignal.timeout(20_000)
      });
      if (!response.ok) throw new Error(`TON account history: HTTP ${response.status}`);
      const page = (await response.json()) as { transactions?: TonTransaction[] };
      if (!Array.isArray(page.transactions)) throw new Error('Invalid TON account history page');
      return page.transactions;
    }
  };
}

export function createTonSource(config: {
  history: TonHistory;
  chainId: string;
  address: string;
  fromLt: bigint;
  resources: Resources;
  transactionsPerPoll?: number;
}): EventSource {
  const deployment = normalizeDeployment({
    chain: 'ton',
    chainId: config.chainId,
    address: Address.parse(config.address).toRawString()
  });
  const resource = counterResource(config.resources);
  const limit = config.transactionsPerPoll ?? 48;
  if (u64(config.fromLt) < 1n || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Invalid TON index range');
  }
  return {
    deployment,
    start: config.fromLt,
    async poll(cursor) {
      const head = await config.history.finalizedHead();
      if (head.chainId !== deployment.chainId) throw new Error('TON index network mismatch');
      if (!Number.isSafeInteger(head.seqno) || head.seqno < 0)
        throw new Error('Invalid TON masterchain head');
      const page = await config.history.transactions(deployment.address, cursor, limit);
      if (page.length > limit) throw new Error('TON history page exceeds its limit');
      const events: IndexedEvent[] = [];
      let next = cursor;
      for (const tx of page) {
        const lt = u64(tx.lt);
        if (lt < next || Address.parse(tx.account).toRawString() !== deployment.address) {
          throw new Error('Unexpected TON account transaction');
        }
        if (next === config.fromLt ? lt !== next : u64(tx.prev_trans_lt) !== next - 1n) {
          throw new Error('TON account history has a gap');
        }
        if (
          tx.emulated ||
          !Number.isSafeInteger(tx.mc_block_seqno) ||
          tx.mc_block_seqno < 1 ||
          tx.mc_block_seqno > head.seqno
        )
          break;
        next = lt + 1n;
        if (
          tx.description.aborted !== false ||
          !tx.description.compute_ph?.success ||
          !tx.description.action?.success ||
          tx.in_msg?.bounced ||
          !tx.in_msg?.source
        )
          continue;
        for (const [index, message] of tx.out_msgs.entries()) {
          if (message.destination || !message.message_content?.body) continue;
          const data = Cell.fromBase64(message.message_content.body).beginParse();
          if (data.remainingBits < 32 || data.loadUint(32) !== TON_RECORD) continue;
          const owner = data.loadAddress().toRawString();
          const value = counterValue(data.loadUintBig(64));
          data.endParse();
          if (owner !== Address.parse(tx.in_msg.source).toRawString()) {
            throw new Error('TON Dubhe event owner does not match its sender');
          }
          events.push({
            transaction: rawHash(tx.hash),
            height: lt,
            index,
            resource,
            owner,
            change: { kind: 'set', value }
          });
        }
      }
      return { next, events };
    }
  };
}
