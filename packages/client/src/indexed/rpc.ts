export type RpcRequest = <T>(method: string, params?: unknown) => Promise<T>;

export function createJsonRpc(url: string, request: typeof fetch = fetch): RpcRequest {
  return async <T>(method: string, params: unknown = []): Promise<T> => {
    const response = await request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
    const body = (await response.json()) as { result?: T; error?: { message: string } };
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    if (!('result' in body)) throw new Error(`${method}: missing result`);
    return body.result as T;
  };
}
