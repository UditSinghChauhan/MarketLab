/**
 * Deploys while someone is on the site (docs/adr/0009-deploys-with-a-single-writer.md).
 *
 * Two engine hosts in one process play the old and the new instance, each on
 * its own connections to one real PostgreSQL database. The market clock of the
 * old one is driven by hand with a fake clock; waiting for the lock is real time.
 *
 * Needs TEST_DATABASE_URL; skipped without it. PGlite has a single connection,
 * so it cannot show two writers.
 */

import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";

import { EngineHost, IDLE_AFTER_MS } from "./host.js";
import { PostgresLog, type Connector } from "./log/postgres.js";
import { LockWaitTimeoutError } from "./log/types.js";
import { clock, hostOptions } from "./test/fixtures.js";
import { createDatabase, testDatabaseUrl, type TestDatabase } from "./test/process.js";

const TICK_MS = 600;
const MINUTE = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!testDatabaseUrl)("a deploy while someone watches", () => {
  const admin = testDatabaseUrl ?? "";
  let db: TestDatabase | undefined;
  const clients = new Set<pg.Client>();
  const hosts: EngineHost[] = [];

  afterEach(async () => {
    for (const host of hosts) host.stopClock();
    hosts.length = 0;
    await Promise.all([...clients].map((client) => client.end().catch(() => undefined)));
    clients.clear();
    await db?.drop();
    db = undefined;
  });

  /** Connections to the test database, each closed after the test. */
  function connector(url: string): Connector<pg.Client> {
    return {
      connect: async () => {
        const client = new pg.Client({ connectionString: url });
        clients.add(client);
        await client.connect();
        return client;
      },
      disconnect: async (client) => {
        clients.delete(client);
        await client.end();
      },
    };
  }

  /** The old instance: a host on its own log, with a `beat` that advances its fake clock. */
  async function oldInstance(url: string) {
    const log = await PostgresLog.connect(connector(url));
    const time = clock();
    const host = await EngineHost.start({
      ...hostOptions(log, time.now),
      snapshotMs: 10 * MINUTE,
      warmupTicks: 50,
    });
    hosts.push(host);
    const beat = async (ms: number) => {
      for (let t = 0; t < ms; t += TICK_MS) {
        time.advance(TICK_MS);
        await host.clockTick();
      }
    };
    return { log, host, beat };
  }

  it("reproduces the failed deploys: while A has a watcher, B never gets the lock", async () => {
    db = await createDatabase(admin);
    const a = await oldInstance(db.url);
    a.host.watch(() => 1); // the landing page's hero holds a stream open

    // B waits for the lock, as a new instance does, with a short LOCK_WAIT_MS.
    const waited = Date.now();
    const b = PostgresLog.connect(connector(db.url), { timeoutMs: 3_000, pollMs: 200 }).then(
      () => "acquired",
      (error: unknown) => error,
    );
    // Meanwhile A runs for far longer than its idle threshold: twice over in
    // market time, and for the whole of B's wait in real time.
    for (let i = 0; i < 12; i++) {
      await a.beat(IDLE_AFTER_MS / 6);
      await sleep(250);
    }

    expect(await b).toBeInstanceOf(LockWaitTimeoutError);
    expect(Date.now() - waited).toBeGreaterThanOrEqual(3_000);
    // A never let go: it stayed active, connected and writing.
    expect(a.host.active).toBe(true);
    expect(a.log.connected).toBe(true);
    expect(a.host.healthy).toBe(true);
  }, 30_000);
});
