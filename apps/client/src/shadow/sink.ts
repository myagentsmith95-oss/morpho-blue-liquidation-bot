import pg from "pg";
import type { Pool } from "pg";

import type { ShadowEvent } from "./types";

const CREATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shadow_events (
  id BIGSERIAL PRIMARY KEY,
  ts TIMESTAMPTZ NOT NULL,
  block_number TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  market_id TEXT NOT NULL,
  borrower TEXT NOT NULL,
  seized TEXT NOT NULL,
  repaid TEXT NOT NULL,
  est_bonus_usd TEXT,
  venue TEXT,
  gas_used TEXT NOT NULL,
  sim_ok BOOLEAN NOT NULL,
  sim_error TEXT,
  head_at TIMESTAMPTZ NOT NULL,
  decision_at TIMESTAMPTZ NOT NULL,
  sim_done_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS shadow_events_ts_idx ON shadow_events (ts);
CREATE INDEX IF NOT EXISTS shadow_events_market_ts_idx ON shadow_events (market_id, ts);
`;

const COLUMNS = [
  "ts",
  "block_number",
  "chain_id",
  "market_id",
  "borrower",
  "seized",
  "repaid",
  "est_bonus_usd",
  "venue",
  "gas_used",
  "sim_ok",
  "sim_error",
  "head_at",
  "decision_at",
  "sim_done_at",
] as const;

function eventRow(event: ShadowEvent): unknown[] {
  return [
    event.ts,
    event.blockNumber,
    event.chainId,
    event.marketId,
    event.borrower,
    event.seized,
    event.repaid,
    event.estBonusUsd,
    event.venue,
    event.gasUsed,
    event.simOk,
    event.simError,
    event.headAt,
    event.decisionAt,
    event.simDoneAt,
  ];
}

export interface ShadowEventSinkOptions {
  logTag?: string;
  databaseUrl?: string;
  flushIntervalMs?: number;
  batchSize?: number;
  poolFactory?: (connectionString: string) => Pool;
}

export class ShadowEventSink {
  private readonly logTag: string;
  private readonly databaseUrl?: string;
  private readonly flushIntervalMs: number;
  private readonly batchSize: number;
  private readonly poolFactory: (connectionString: string) => Pool;
  private pool?: Pool;
  private buffer: ShadowEvent[] = [];
  private flushTimer?: NodeJS.Timeout;
  private flushing: Promise<void> | null = null;
  private schemaReady = false;
  private schemaPromise: Promise<void> | null = null;
  private closed = false;

  constructor(options: ShadowEventSinkOptions = {}) {
    this.logTag = options.logTag ?? "[shadow-sink]: ";
    this.databaseUrl = options.databaseUrl;
    this.flushIntervalMs = options.flushIntervalMs ?? 5_000;
    this.batchSize = options.batchSize ?? 50;
    this.poolFactory =
      options.poolFactory ??
      ((connectionString) =>
        new pg.Pool({
          connectionString,
          max: 2,
          connectionTimeoutMillis: 5_000,
          idleTimeoutMillis: 30_000,
        }));
  }

  start(): void {
    if (!this.databaseUrl) {
      console.warn(`${this.logTag}DATABASE_URL is not set; shadow events will go to stdout only`);
      return;
    }

    this.pool = this.poolFactory(this.databaseUrl);
    this.pool.on("error", (error) => {
      console.error(`${this.logTag}Postgres pool error (bot continues):`, error);
    });

    void this.ensureSchema().catch((error: unknown) => {
      console.error(
        `${this.logTag}Postgres schema initialization failed (will retry on flush):`,
        error,
      );
    });

    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.flushTimer.unref?.();
  }

  record(event: ShadowEvent): void {
    // Stdout is always the backup sink, independent of Postgres health.
    console.log(`SHADOW_EVENT ${JSON.stringify(event)}`);

    if (!this.pool || this.closed) return;

    this.buffer.push(event);
    if (this.buffer.length >= this.batchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<void> {
    if (this.closed) return;
    if (this.flushing) return this.flushing;

    this.flushing = this.flushOnce().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    if (this.buffer.length === 0) return;

    const batch = this.buffer.splice(0, this.buffer.length);
    try {
      await this.ensureSchema();
      if (!this.pool) throw new Error("DATABASE_URL is not configured");
      await this.insertBatch(batch);
    } catch (error) {
      console.error(
        `${this.logTag}Postgres insert failed for ${batch.length} event(s); logging fallback lines:`,
        error,
      );
      for (const event of batch) {
        console.log(`SHADOW_EVENT_DB_FALLBACK ${JSON.stringify(event)}`);
      }
    }
  }

  private ensureSchema(): Promise<void> {
    if (this.schemaReady) return Promise.resolve();
    if (this.schemaPromise) return this.schemaPromise;
    if (!this.pool) return Promise.reject(new Error("DATABASE_URL is not configured"));

    this.schemaPromise = this.pool
      .query(CREATE_SCHEMA_SQL)
      .then(() => {
        this.schemaReady = true;
      })
      .finally(() => {
        this.schemaPromise = null;
      });

    return this.schemaPromise;
  }

  private async insertBatch(batch: ShadowEvent[]): Promise<void> {
    if (!this.pool) throw new Error("DATABASE_URL is not configured");

    const rowsPerChunk = 50;
    for (let offset = 0; offset < batch.length; offset += rowsPerChunk) {
      const chunk = batch.slice(offset, offset + rowsPerChunk);
      const values: unknown[] = [];
      const placeholders: string[] = [];

      for (const event of chunk) {
        const row = eventRow(event);
        const start = values.length;
        placeholders.push(`(${row.map((_, index) => `$${start + index + 1}`).join(", ")})`);
        values.push(...row);
      }

      await this.pool.query(
        `INSERT INTO shadow_events (${COLUMNS.join(", ")}) VALUES ${placeholders.join(", ")}`,
        values,
      );
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.flushTimer) clearInterval(this.flushTimer);
    try {
      await this.flush();
      if (this.flushing) await this.flushing;
    } catch (error) {
      console.error(`${this.logTag}error during final flush:`, error);
    }
    try {
      await this.pool?.end();
    } catch (error) {
      console.error(`${this.logTag}error closing Postgres pool:`, error);
    }
  }
}
