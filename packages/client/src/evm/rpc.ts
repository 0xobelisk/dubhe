export type RpcRequest = <T>(method: string, params?: readonly unknown[]) => Promise<T>;

export function createEvmRpc(url: string, request: typeof fetch = fetch): RpcRequest {
  return async <T>(method: string, params: readonly unknown[] = []): Promise<T> => {
    const response = await request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });
    if (!response.ok) throw new Error(`EVM RPC ${method}: HTTP ${response.status}`);
    const body = (await response.json()) as { result: T; error?: { message: string } };
    if (body.error) throw new Error(`EVM RPC ${method}: ${body.error.message}`);
    if (!('result' in body)) throw new Error(`EVM RPC ${method}: missing result`);
    return body.result;
  };
}

export function quantity(value: bigint): string {
  if (value < 0n) throw new Error('Negative EVM quantity');
  return '0x' + value.toString(16);
}
