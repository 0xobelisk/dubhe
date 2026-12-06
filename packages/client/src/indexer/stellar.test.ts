import { Address, Contract, Keypair, Networks, StrKey, rpc, xdr } from '@stellar/stellar-sdk';
import { expect, it } from 'vitest';
import { stellarChainId } from '../stellar/client';
import { createStellarSource } from './stellar';

const address = StrKey.encodeContract(Buffer.alloc(32, 1));
const foreign = StrKey.encodeContract(Buffer.alloc(32, 2));
const owner = Keypair.random().publicKey();
const txHash = 'c'.repeat(64);

function event(
  id: string,
  ledger: number,
  value: number,
  contract = address
): rpc.Api.EventResponse {
  return {
    id,
    ledger,
    type: 'contract',
    ledgerClosedAt: '',
    transactionIndex: 1,
    operationIndex: 0,
    inSuccessfulContractCall: true,
    txHash,
    contractId: new Contract(contract),
    topic: [
      xdr.ScVal.scvSymbol('dubhe'),
      xdr.ScVal.scvSymbol('value'),
      Address.fromString(owner).toScVal()
    ],
    value: xdr.ScVal.scvMap([
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol('field_value'),
        val: xdr.ScVal.scvU32(value)
      })
    ])
  };
}

it('keeps Stellar event IDs, traverses all matching pages, and stops at the exclusive ledger bound', async () => {
  const calls: rpc.Api.GetEventsRequest[] = [];
  const source = createStellarSource({
    chainId: stellarChainId(Networks.TESTNET),
    address,
    fromLedger: 10n,
    ledgersPerPoll: 2,
    eventsPerPage: 2,
    resources: { value: 'u32' },
    server: {
      async getNetwork() {
        return { passphrase: Networks.TESTNET, protocolVersion: '30' };
      },
      async getHealth() {
        return { status: 'healthy', latestLedger: 15, oldestLedger: 9, ledgerRetentionWindow: 7 };
      },
      async getEvents(request) {
        calls.push(request);
        const events = request.cursor
          ? [event('third', 11, 2), event('outside', 12, 3)]
          : [event('first', 10, 1), event('foreign', 11, 8, foreign)];
        return { events, latestLedger: 15, oldestLedger: 9, cursor: events.at(-1)!.id };
      }
    }
  });
  const page = await source.poll(10n);
  expect(page.next).toBe(12n);
  expect(page.events).toEqual([
    {
      eventId: 'first',
      transaction: txHash,
      index: 0,
      height: 10n,
      resource: 'value',
      owner,
      change: { kind: 'set', value: { value: '1' } }
    },
    {
      eventId: 'third',
      transaction: txHash,
      index: 0,
      height: 11n,
      resource: 'value',
      owner,
      change: { kind: 'set', value: { value: '2' } }
    }
  ]);
  expect(calls[0]).toMatchObject({ startLedger: 10, endLedger: 12 });
  expect(calls[1]).toMatchObject({ cursor: 'foreign' });
  expect(calls[1]).not.toHaveProperty('endLedger');
  await expect(source.poll(8n)).rejects.toThrow('history is pruned');
});
