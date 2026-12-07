import { createRequire } from 'node:module';
import type * as SQLite from 'node:sqlite';
import {
  encodeRecordKey,
  normalizeAddress,
  normalizeDeployment,
  type Deployment,
  type IndexedRecord,
  type RecordQuery,
  type RecordValue
} from '../indexed/types';

export interface IndexedEvent {
  transaction: string;
  /** A NEAR receipt is independently executed and numbered within its originating transaction. */
  receipt?: string;
  /** Native event ID for chains whose RPC supplies a unique ID per event. */
  eventId?: string;
  index: number;
  height: bigint;
  resource: string;
  owner?: string;
  key?: RecordQuery['key'];
  change:
    | { kind: 'set'; value: RecordValue }
    | { kind: 'delete' }
    | { kind: 'field'; name: string; value?: RecordValue[string] };
}

export interface EventSource {
  deployment: Deployment;
  start: bigint;
  poll(cursor: bigint): Promise<{ next: bigint; events: IndexedEvent[] }>;
}

function deploymentKey(deployment: Deployment) {
  const scope = normalizeDeployment(deployment);
  return [scope.chain, scope.chainId, scope.address] as const;
}

function recordKey(query: RecordQuery) {
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(query.resource)) throw new Error('Invalid resource name');
  return [
    ...deploymentKey(query),
    query.resource,
    query.owner === undefined ? '' : normalizeAddress(query.chain, query.owner),
    encodeRecordKey(query.key)
  ] as const;
}

const createEvents = `
  CREATE TABLE IF NOT EXISTS events (
    chain TEXT, chain_id TEXT, deployment TEXT, event_id TEXT, event_index INTEGER,
    transaction_id TEXT NOT NULL, height TEXT NOT NULL, resource TEXT NOT NULL,
    owner TEXT NOT NULL, change_json TEXT NOT NULL, record_key TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (chain, chain_id, deployment, event_id, event_index)
  ) STRICT;
`;

const createRecords = `
  CREATE TABLE IF NOT EXISTS records (
    chain TEXT, chain_id TEXT, deployment TEXT, resource TEXT, owner TEXT,
    record_key TEXT NOT NULL DEFAULT '', value_json TEXT NOT NULL, transaction_id TEXT NOT NULL,
    height TEXT NOT NULL, receipt_id TEXT,
    PRIMARY KEY (chain, chain_id, deployment, resource, owner, record_key)
  ) STRICT;
`;

function upgradeSchema(db: SQLite.DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const events = db.prepare('PRAGMA table_info(events)').all();
    if (events.length && !events.some(({ name }) => name === 'event_id')) {
      db.exec(`
        ALTER TABLE events RENAME TO legacy_events;
        ${createEvents}
        INSERT INTO events (chain, chain_id, deployment, event_id, event_index,
                            transaction_id, height, resource, owner, change_json)
        SELECT chain, chain_id, deployment, transaction_id, event_index,
               transaction_id, height, resource, owner, change_json
        FROM legacy_events;
        DROP TABLE legacy_events;
      `);
    } else {
      db.exec(createEvents);
      if (events.length && !events.some(({ name }) => name === 'record_key')) {
        db.exec("ALTER TABLE events ADD COLUMN record_key TEXT NOT NULL DEFAULT ''");
      }
    }
    const records = db.prepare('PRAGMA table_info(records)').all();
    if (!records.some(({ name }) => name === 'receipt_id')) {
      db.exec('ALTER TABLE records ADD COLUMN receipt_id TEXT');
    }
    if (!records.some(({ name }) => name === 'record_key')) {
      db.exec(`
        ALTER TABLE records RENAME TO legacy_records;
        ${createRecords}
        INSERT INTO records (chain, chain_id, deployment, resource, owner,
                             value_json, transaction_id, height, receipt_id)
        SELECT chain, chain_id, deployment, resource, owner,
               value_json, transaction_id, height, receipt_id FROM legacy_records;
        DROP TABLE legacy_records;
      `);
    }
    db.exec(
      'CREATE INDEX IF NOT EXISTS events_resource ON events (chain, chain_id, deployment, resource)'
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export class MultiChainIndex {
  private readonly db: SQLite.DatabaseSync;

  constructor(filename: string) {
    const { DatabaseSync } = createRequire(process.execPath)('node:sqlite') as typeof SQLite;
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS cursors (
        chain TEXT, chain_id TEXT, deployment TEXT, next_height TEXT NOT NULL,
        PRIMARY KEY (chain, chain_id, deployment)
      ) STRICT;
      ${createRecords}
    `);
    try {
      upgradeSchema(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    this.db.close();
  }

  getRecord(query: RecordQuery): IndexedRecord | null {
    const row = this.db
      .prepare(
        `
      SELECT value_json, transaction_id, height, receipt_id FROM records
      WHERE chain = ? AND chain_id = ? AND deployment = ? AND resource = ? AND owner = ? AND record_key = ?
    `
      )
      .get(...recordKey(query)) as
      | { value_json: string; transaction_id: string; height: string; receipt_id: string | null }
      | undefined;
    return row
      ? {
          value: JSON.parse(row.value_json),
          transaction: row.transaction_id,
          height: row.height,
          ...(row.receipt_id && { receipt: row.receipt_id })
        }
      : null;
  }

  /** Return newest indexed changes for one deployed resource. Before is a strict pagination cursor. */
  getHistory(query: Pick<RecordQuery, keyof Deployment | 'resource'>, limit = 50, before?: string) {
    if (!/^[A-Za-z_][A-Za-z_0-9]*$/.test(query.resource)) throw new Error('Invalid resource name');
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new Error('Invalid index history page size');
    if (
      before !== undefined &&
      (!/^[1-9][0-9]{0,18}$/.test(before) || BigInt(before) > (1n << 63n) - 1n)
    )
      throw new Error('Invalid index history cursor');
    const rows = this.db
      .prepare(
        `
      SELECT CAST(rowid AS TEXT) AS cursor, event_id, event_index, transaction_id, height,
        owner, record_key, change_json
      FROM events
      WHERE chain = ? AND chain_id = ? AND deployment = ? AND resource = ?
        AND (? IS NULL OR rowid < CAST(? AS INTEGER))
      ORDER BY rowid DESC LIMIT ?
    `
      )
      .all(...deploymentKey(query), query.resource, before ?? null, before ?? null, limit) as {
      cursor: string;
      event_id: string;
      event_index: number;
      transaction_id: string;
      height: string;
      owner: string;
      record_key: string;
      change_json: string;
    }[];
    return rows.map((row) => ({
      cursor: row.cursor,
      eventId: row.event_id,
      index: row.event_index,
      transaction: row.transaction_id,
      height: row.height,
      ...(row.owner && { owner: row.owner }),
      ...(row.record_key && { key: JSON.parse(row.record_key) as RecordQuery['key'] }),
      change: JSON.parse(row.change_json) as IndexedEvent['change']
    }));
  }

  private cursor(source: EventSource): bigint {
    const row = this.db
      .prepare(
        `
      SELECT next_height FROM cursors WHERE chain = ? AND chain_id = ? AND deployment = ?
    `
      )
      .get(...deploymentKey(source.deployment)) as { next_height: string } | undefined;
    return row ? BigInt(row.next_height) : source.start;
  }

  /** Read and commit one bounded page. A competing writer may commit this page first. */
  async sync(source: EventSource): Promise<{ indexed: number; progressed: boolean }> {
    const start = this.cursor(source);
    const { next, events } = await source.poll(start);
    if (next < start || events.some(({ height }) => height < start || height >= next)) {
      throw new Error('Event source returned an invalid cursor or event height');
    }
    if (next === start) return { indexed: 0, progressed: false };

    let indexed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.cursor(source) !== start) {
        this.db.exec('ROLLBACK');
        return { indexed: 0, progressed: true };
      }
      for (const event of events) indexed += this.apply(source.deployment, event);
      this.db
        .prepare(
          `
        INSERT INTO cursors VALUES (?, ?, ?, ?)
        ON CONFLICT (chain, chain_id, deployment) DO UPDATE SET next_height = excluded.next_height
      `
        )
        .run(...deploymentKey(source.deployment), next.toString());
      this.db.exec('COMMIT');
      return { indexed, progressed: true };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private apply(deployment: Deployment, event: IndexedEvent): number {
    const query = { ...deployment, resource: event.resource, owner: event.owner, key: event.key };
    const key = recordKey(query);
    const inserted = this.db
      .prepare(
        `
      INSERT INTO events (chain, chain_id, deployment, event_id, event_index,
                          transaction_id, height, resource, owner, change_json, record_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (chain, chain_id, deployment, event_id, event_index) DO NOTHING
    `
      )
      .run(
        ...deploymentKey(deployment),
        event.eventId ?? event.receipt ?? event.transaction,
        event.index,
        event.transaction,
        event.height.toString(),
        event.resource,
        key[4],
        JSON.stringify(event.change),
        key[5]
      );
    if (inserted.changes === 0) return 0;

    if (event.change.kind === 'delete') {
      this.db
        .prepare(
          `
        DELETE FROM records
        WHERE chain = ? AND chain_id = ? AND deployment = ? AND resource = ? AND owner = ? AND record_key = ?
      `
        )
        .run(...key);
      return 1;
    }

    const value =
      event.change.kind === 'set' ? event.change.value : { ...this.getRecord(query)?.value };
    if (event.change.kind === 'field') {
      if (event.change.value === undefined) delete value[event.change.name];
      else
        Object.defineProperty(value, event.change.name, {
          value: event.change.value,
          enumerable: true,
          configurable: true
        });
    }
    this.db
      .prepare(
        `
      INSERT INTO records (chain, chain_id, deployment, resource, owner, record_key,
                           value_json, transaction_id, height, receipt_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (chain, chain_id, deployment, resource, owner, record_key) DO UPDATE SET
        value_json = excluded.value_json, transaction_id = excluded.transaction_id,
        height = excluded.height, receipt_id = excluded.receipt_id
    `
      )
      .run(
        ...key,
        JSON.stringify(value),
        event.transaction,
        event.height.toString(),
        event.receipt ?? null
      );
    return 1;
  }
}
