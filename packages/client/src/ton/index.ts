import {
  Address,
  beginCell,
  contractAddress,
  type Cell,
  type StateInit,
  type TupleReader
} from '@ton/core';
import type { TonDeployment } from '../deployment';
import { createIndexClient } from '../indexed/client';
import { counterResource, counterValue, u64 } from '../indexed/counter';
import { normalizeDeployment, type Resources } from '../indexed/types';

export const TON_SET_VALUE = 0x44554248;
export const TON_RECORD = 0x44554245;
export { createJsonRpc as createTonRpc } from '../indexed/rpc';

export interface TonReader {
  chainId(): Promise<string>;
  getValue(address: Address, owner: Address): Promise<TupleReader>;
}

/** Wallet adapter that waits for the successful, finalized destination transaction. */
export interface TonSigner {
  sendAndConfirm(message: {
    to: Address;
    body: Cell;
    init?: StateInit;
  }): Promise<{ address: Address; lt: bigint; transaction: string }>;
}

export function createClient(config: {
  reader: TonReader;
  chainId: string;
  resources: Resources;
  signer?: TonSigner;
  indexUrl?: string;
}) {
  const resource = counterResource(config.resources);
  const index = config.indexUrl ? createIndexClient(config.indexUrl) : undefined;
  async function ensureChain() {
    if ((await config.reader.chainId()) !== config.chainId) throw new Error('TON network mismatch');
  }
  function scope(address: Address) {
    return normalizeDeployment({
      chain: 'ton',
      chainId: config.chainId,
      address: address.toRawString()
    });
  }
  async function send(to: Address, body: Cell, init?: StateInit) {
    if (!config.signer) throw new Error('A TON wallet signer is required');
    await ensureChain();
    const result = await config.signer.sendAndConfirm({ to, body, ...(init && { init }) });
    if (
      !to.equals(result.address) ||
      !/^[0-9a-f]{64}$/.test(result.transaction) ||
      u64(result.lt) < 1n
    ) {
      throw new Error('TON signer did not return a valid destination transaction');
    }
    return result;
  }
  return {
    async deploy(code: Cell, workchain = 0): Promise<TonDeployment> {
      const init = { code, data: beginCell().storeBit(false).endCell() };
      const address = contractAddress(workchain, init);
      const result = await send(address, beginCell().endCell(), init);
      return {
        ...scope(address),
        chain: 'ton',
        startHeight: result.lt.toString(),
        transaction: result.transaction
      };
    },
    contract(address: string) {
      const destination = Address.parse(address);
      const deployment = scope(destination);
      return {
        write(value: bigint) {
          return send(
            destination,
            beginCell().storeUint(TON_SET_VALUE, 32).storeUint(u64(value), 64).endCell()
          );
        },
        async read(owner: string) {
          await ensureChain();
          const stack = await config.reader.getValue(destination, Address.parse(owner));
          const present = stack.readBoolean();
          const value = stack.readBigNumber();
          if (stack.remaining !== 0) throw new Error('Invalid TON getter stack');
          return present ? counterValue(value) : null;
        },
        query(owner: string) {
          if (!index) throw new Error('An index URL is required to query TON records');
          return index.getRecord({
            ...deployment,
            resource,
            owner: Address.parse(owner).toRawString()
          });
        }
      };
    }
  };
}
