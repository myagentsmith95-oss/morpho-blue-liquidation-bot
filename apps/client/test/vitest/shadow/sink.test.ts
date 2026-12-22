import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { ShadowEventSink } from "../../../src/shadow/sink.js";
import type { ShadowEvent } from "../../../src/shadow/types.js";

const event: ShadowEvent = {
  ts: "2026-01-01T00:00:00.000Z",
  blockNumber: "123",
  chainId: 999,
  marketId: "0x1111111111111111111111111111111111111111111111111111111111111111",
  borrower: "0x4444444444444444444444444444444444444444",
  seized: "100",
  repaid: "500",
  estBonusUsd: "1",
  venue: "TestVenue",
  gasUsed: "100000",
  simOk: true,
  simError: null,
  headAt: "2026-01-01T00:00:00.000Z",
  decisionAt: "2026-01-01T00:00:00.001Z",
  simDoneAt: "2026-01-01T00:00:00.002Z",
};

describe("ShadowEventSink", () => {
  it("logs every event as SHADOW_EVENT and inserts a batch into Postgres", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const queries: { sql: string; values?: unknown[] }[] = [];
    const pool = {
      on: vi.fn(),
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        queries.push({ sql, values });
        return { rows: [] };
      }),
      end: vi.fn(async () => {}),
    } as unknown as Pool;

    const sink = new ShadowEventSink({
      databaseUrl: "postgresql://example.invalid/test",
      poolFactory: () => pool,
      flushIntervalMs: 60_000,
    });
    sink.start();
    sink.record(event);
    await sink.flush();

    expect(logSpy).toHaveBeenCalledWith(`SHADOW_EVENT ${JSON.stringify(event)}`);
    expect(
      queries.some((query) => query.sql.includes("CREATE TABLE IF NOT EXISTS shadow_events")),
    ).toBe(true);
    const insert = queries.find((query) => query.sql.includes("INSERT INTO shadow_events"));
    expect(insert).toBeDefined();
    expect(insert?.values).toContain(event.marketId);
    expect(insert?.values).toContain(event.simDoneAt);

    await sink.close();
    logSpy.mockRestore();
  });

  it("falls back to stdout and keeps running when Postgres is down", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = {
      on: vi.fn(),
      query: vi.fn(async () => {
        throw new Error("database unavailable");
      }),
      end: vi.fn(async () => {}),
    } as unknown as Pool;

    const sink = new ShadowEventSink({
      databaseUrl: "postgresql://example.invalid/test",
      poolFactory: () => pool,
      flushIntervalMs: 60_000,
    });
    sink.start();
    sink.record(event);
    await sink.flush();

    expect(logSpy).toHaveBeenCalledWith(`SHADOW_EVENT ${JSON.stringify(event)}`);
    expect(logSpy).toHaveBeenCalledWith(`SHADOW_EVENT_DB_FALLBACK ${JSON.stringify(event)}`);

    await sink.close();
    logSpy.mockRestore();
    errorSpy.mockRestore();
  });
});
