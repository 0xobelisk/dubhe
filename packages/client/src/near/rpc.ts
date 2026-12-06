export class NearRpcError extends Error {
  constructor(readonly method: string, readonly causeName?: string) {
    super(`NEAR RPC ${method} failed${causeName ? `: ${causeName}` : ''}`);
  }
}

export interface NearBlockHeader {
  height: number;
  hash: string;
  prev_height?: number;
  prev_hash: string;
}

export interface NearBlock {
  header: NearBlockHeader;
  chunks: { shard_id: number }[];
}

export type NearOutcomeStatus =
  | 'Unknown'
  | { Failure: unknown }
  | {
      SuccessValue: string;
    }
  | { SuccessReceiptId: string };

export interface NearOutcome {
  id: string;
  block_hash: string;
  outcome: {
    executor_id: string;
    status: NearOutcomeStatus;
    logs: string[];
  };
}

export interface NearTransactionOutcome {
  status: NearOutcomeStatus;
  transaction: { hash: string };
  transaction_outcome: NearOutcome;
  receipts_outcome: NearOutcome[];
}

export function outcomeSucceeded(status: NearOutcomeStatus) {
  return (
    typeof status === 'object' &&
    status !== null &&
    ('SuccessValue' in status || 'SuccessReceiptId' in status)
  );
}

export function createNearRpc(url: string, fetcher: typeof fetch = fetch) {
  return {
    async call<T>(method: string, params: unknown): Promise<T> {
      const response = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'dubhe', method, params }),
        signal: AbortSignal.timeout(20_000)
      });
      if (!response.ok) throw new Error(`NEAR RPC ${method} HTTP status ${response.status}`);
      const envelope = (await response.json()) as {
        result?: T;
        error?: { cause?: { name?: string }; data?: { name?: string } };
      };
      if (envelope.error || envelope.result === undefined) {
        throw new NearRpcError(method, envelope.error?.cause?.name ?? envelope.error?.data?.name);
      }
      return envelope.result;
    }
  };
}

export type NearRpc = ReturnType<typeof createNearRpc>;
