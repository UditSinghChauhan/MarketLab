/**
 * Deploys with a single writer (docs/adr/0009-deploys-with-a-single-writer.md):
 * Render starts the new instance while the old one still runs. Two built
 * servers against one real PostgreSQL database play both parts.
 *
 * Needs TEST_DATABASE_URL (a role that may create databases); skipped without it.
 */

import pg from "pg";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  WRITER_LOCK,
  buildServer,
  connectionsTo,
  createDatabase,
  describeExit,
  eventually,
  health,
  logState,
  loggedCommands,
  openGuest,
  placeOrder,
  startServer,
  testDatabaseUrl,
  withClient,
  writerLockHolders,
  type Exit,
  type ServerProcess,
  type TestDatabase,
} from "./test/process.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves with the exit, or fails if the process is still running after `ms`. */
const exitWithin = (server: ServerProcess, ms: number): Promise<Exit> =>
  Promise.race([
    server.exited,
    sleep(ms).then(() => {
      throw new Error(`still running after ${String(ms)} ms:\n${server.output()}`);
    }),
  ]);

const STARTING = { status: "starting", reason: "waiting for the previous instance" };
/** The application_name of the connection that holds the lock in `holdLock`. */
const OLD_INSTANCE = "marketlab/srv-old-abcde/7e0a08c";

/** The latest session's log sequence numbers, in order. */
const logSequence = (url: string) =>
  withClient(url, async (db) => {
    const { rows } = await db.query<{ seq: number }>(
      "SELECT seq FROM log_entries WHERE session_id = (SELECT MAX(id) FROM sessions) ORDER BY seq",
    );
    return rows.map((r) => r.seq);
  });
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

interface Probe {
  readonly at: number;
  readonly to: "old" | "new";
  readonly status: number;
  readonly retryAfter: string | null;
}

/**
 * A visitor placing one-share orders back to back, sent as Render routes
 * them: to the old instance until the new one's /api/health answers 200, then
 * to the new one. The switch here is instant; Render's comes after its next
 * health check.
 */
function visitor(old: ServerProcess, token: string, next: () => ServerProcess | undefined) {
  const seen: Probe[] = [];
  const state = { running: true };
  const done = (async () => {
    let to: "old" | "new" = "old";
    while (state.running) {
      const target = next();
      // Not listening yet counts as not healthy.
      const healthy = (base: string) =>
        health(base).then(
          (h) => h.status === 200,
          () => false,
        );
      if (to === "old" && target && (await healthy(target.base))) to = "new";
      const base = to === "new" && target ? target.base : old.base;
      try {
        const res = await fetch(`${base}/api/orders`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ type: "market", symbol: "ORBT", side: "buy", qty: 1 }),
        });
        await res.arrayBuffer();
        seen.push({
          at: Date.now(),
          to,
          status: res.status,
          retryAfter: res.headers.get("retry-after"),
        });
      } catch {
        seen.push({ at: Date.now(), to, status: 0, retryAfter: null });
      }
      await sleep(20);
    }
  })();
  return {
    seen,
    stop: async () => {
      state.running = false;
      await done;
    },
  };
}

describe.skipIf(!testDatabaseUrl)("a deploy: two instances, one command log", () => {
  const admin = testDatabaseUrl ?? "";
  let db: TestDatabase;
  const servers: ServerProcess[] = [];
  let holder: pg.Client | undefined;

  beforeAll(async () => {
    await buildServer("deploy");
  }, 60_000);

  afterEach(async () => {
    for (const server of servers) {
      if (server.child.exitCode === null && server.child.signalCode === null) {
        server.child.kill("SIGKILL");
        await server.exited;
      }
    }
    servers.length = 0;
    await holder?.end().catch(() => undefined);
    holder = undefined;
    await db.drop();
  });

  /**
   * Holds the writer lock on a bare connection that never answers a handover
   * request, as an instance from before handovers did.
   */
  async function holdLock(url: string) {
    holder = new pg.Client({ connectionString: url, application_name: OLD_INSTANCE });
    await holder.connect();
    await holder.query("SELECT pg_advisory_lock($1)", [WRITER_LOCK]);
  }

  async function start(env: Record<string, string> = {}, ready = true) {
    const server = await startServer({ databaseUrl: db.url, env, ready });
    servers.push(server);
    return server;
  }

  /** The new instance: listening, but not ready until it holds the lock. */
  async function startWaiting(env: Record<string, string> = {}) {
    const server = await start(env, false);
    await server.waitFor("lock_waiting");
    return server;
  }

  it("hands over within seconds while a visitor is on the old instance", async () => {
    db = await createDatabase(admin);
    const old = await start();
    const token = await openGuest(old.base);
    expect(await placeOrder(old.base, token, 5)).toBe(201);
    // Someone is on the site: the landing page's hero holds a stream open,
    // which keeps the old instance active (it would never go idle).
    const stream = await fetch(`${old.base}/api/stream?symbol=ORBT`);
    expect(stream.status).toBe(200);
    const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"type":"hello"');
    const streamEnded = (async () => {
      for (;;) if ((await reader.read()).done) return Date.now();
    })();

    // A visitor keeps trading throughout; the new instance starts.
    const routing: { next?: ServerProcess } = {};
    const trading = visitor(old, token, () => routing.next);
    await sleep(300);
    const next = await start({}, false);
    routing.next = next;
    const ready = await next.waitFor("engine_ready", 10_000);
    await eventually(
      () => Promise.resolve(trading.seen.some((p) => p.to === "new" && p.status === 201)),
      5_000,
      "an order to succeed on the new instance",
    );
    await sleep(300);
    await trading.stop();

    const started = await old.waitFor("handover_started");
    const completed = await old.waitFor("handover_completed");
    const acquired = await next.waitFor("lock_acquired");
    const lastOld = trading.seen.filter((p) => p.to === "old" && p.status !== 503).at(-1);
    const firstNew = trading.seen.find((p) => p.to === "new" && p.status === 201);
    const refused = trading.seen.filter((p) => p.status === 503);
    const windowMs = Number(ready.time) - Number(started.time);
    console.info(
      [
        `new instance waited ${String(acquired.waitedMs)} ms for the lock`,
        `old instance handed over in ${String(completed.ms)} ms`,
        `refusing work to new instance ready: ${String(windowMs)} ms`,
        `visitor: last order on old to first on new ${String((firstNew?.at ?? 0) - (lastOld?.at ?? 0))} ms, ${String(refused.length)} orders answered 503`,
      ].join("; "),
    );
    expect(Number(acquired.waitedMs)).toBeLessThan(3_000);
    expect(windowMs).toBeLessThan(3_000);

    // Every 503 said when to retry, and no order vanished or was logged
    // twice: each one answered with anything but 503 is in the log once.
    for (const p of refused) expect(p).toMatchObject({ to: "old", retryAfter: "2" });
    expect(trading.seen.every((p) => p.status !== 0)).toBe(true);
    const answered = trading.seen.filter((p) => p.status !== 503).length;
    expect(await loggedCommands(db.url)).toHaveLength(1 + answered);

    // The old instance ended its stream before releasing the log, and refuses everything.
    expect(await streamEnded).toBeLessThanOrEqual(Number(completed.time));
    expect(await health(old.base)).toMatchObject({
      status: 503,
      body: { status: "stopping", reason: "another instance owns the command log" },
    });
    expect((await fetch(`${old.base}/api/stream?symbol=ORBT`)).status).toBe(503);
    expect(old.events.map((e) => e.event)).not.toContain("persistence_failed");

    // The new instance restored the old one's final snapshot, replayed
    // nothing after it, and has its exact state.
    expect(await next.waitFor("replay_verified")).toMatchObject({
      seq: completed.seq,
      snapshotSeq: completed.seq,
      entries: 0,
      stateHash: completed.stateHash,
    });
    const head = (await logState(db.url)).head;
    expect(await logSequence(db.url)).toEqual(upTo(head)); // gap-free
    expect(await writerLockHolders(db.url)).toBe(1);

    // Render stops the old instance: it exits cleanly and writes nothing.
    const sent = old.signal("SIGTERM");
    const exit = await exitWithin(old, 10_000);
    expect(exit.code, describeExit(exit, old.output())).toBe(0);
    expect(exit.at - sent).toBeLessThan(5_000);
    expect(old.events.find((e) => e.event === "shutdown_completed")).toMatchObject({
      finalFlush: "handed-over",
      level: 30,
    });
    expect((await logState(db.url)).head).toBe(head);
    // The new instance writes on from there (its ticks, then the order), gap-free.
    expect(await placeOrder(next.base, token, 2)).toBe(201);
    const after = (await logState(db.url)).head;
    expect(after).toBeGreaterThan(head);
    expect(await logSequence(db.url)).toEqual(upTo(after));

    next.signal("SIGTERM");
    expect((await exitWithin(next, 10_000)).code).toBe(0);
  }, 60_000);

  it("gives up after LOCK_WAIT_MS if the holder never answers (an instance from before handovers)", async () => {
    db = await createDatabase(admin);
    await holdLock(db.url);

    const sent = Date.now();
    const next = await startWaiting({ LOCK_WAIT_MS: "3000" });
    expect(await health(next.base)).toEqual({ status: 503, body: STARTING });
    const exit = await exitWithin(next, 10_000);
    const waited = exit.at - sent;
    console.info(`the new instance gave up after ${String(waited)} ms`);
    expect(exit.code, describeExit(exit, next.output())).toBe(1);
    expect(waited).toBeGreaterThanOrEqual(3_000);
    expect(waited).toBeLessThan(6_000);
    expect(next.events.map((e) => e.event)).not.toContain("lock_acquired");
    expect(next.events.at(-1)).toMatchObject({ event: "lock_waiting", gaveUp: true, level: 50 });
    // Each report names who holds the lock, read from pg_locks and pg_stat_activity.
    const waiting = next.events.filter((e) => e.event === "lock_waiting");
    for (const report of waiting) {
      expect(report).toMatchObject({
        holderApplicationName: OLD_INSTANCE,
        holderBackendStart: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) as unknown,
      });
    }

    // The holder was never disturbed, and the new instance left nothing behind.
    expect(await writerLockHolders(db.url)).toBe(1);
    await eventually(
      async () => (await connectionsTo(admin, db.name)) === 1, // the holder's own
      2_000,
      "the new instance's connection to close",
    );
  }, 60_000);

  it("after the takeover, the old instance answers 503 at once and still stops cleanly", async () => {
    db = await createDatabase(admin);
    const old = await start({ IDLE_AFTER_MS: "1500" });
    await old.waitFor("log_suspended", 10_000);

    // Nobody was on the old instance: the new one takes over at once.
    const next = await start();
    const acquired = await next.waitFor("lock_acquired");
    expect(Number(acquired.waitedMs)).toBeLessThan(1_000);
    expect((await health(next.base)).status).toBe(200);
    const before = await logState(db.url);

    // A request still routed to the old instance must not wait or write.
    const asked = performance.now();
    const res = await fetch(`${old.base}/api/session`, { method: "POST" });
    const took = performance.now() - asked;
    console.info(`the old instance refused in ${took.toFixed(0)} ms`);
    expect(res.status).toBe(503);
    expect(took).toBeLessThan(1_500);
    const oldHealth = await health(old.base);
    expect(oldHealth.status).toBe(503);
    expect(oldHealth.body).toMatchObject({
      status: "stopping",
      reason: "another instance owns the command log",
    });
    expect((await fetch(`${old.base}/api/markets`)).status).toBe(503);

    // No false fatal error: it waits for SIGTERM, then exits cleanly.
    await sleep(1_000);
    expect(old.child.exitCode).toBeNull();
    expect(old.events.filter((e) => e.event === "persistence_failed")).toEqual([
      expect.objectContaining({ fatal: false, level: 40 }),
    ]);
    const sent = old.signal("SIGTERM");
    const exit = await exitWithin(old, 10_000);
    expect(exit.code, describeExit(exit, old.output())).toBe(0);
    expect(exit.at - sent).toBeLessThan(5_000);
    expect(old.events.find((e) => e.event === "shutdown_completed")).toMatchObject({
      finalFlush: "owned-elsewhere",
      exitCode: 0,
    });

    expect((await logState(db.url)).head).toBe(before.head);
    expect((await health(next.base)).status).toBe(200);
    next.signal("SIGTERM");
    expect((await exitWithin(next, 10_000)).code).toBe(0);
  }, 60_000);

  it("ends a stream that is open on the old instance when it finds it was superseded", async () => {
    // A stream keeps the old instance active, so it cannot release the lock
    // while one is open (the first test). The reachable case is a visitor who
    // reaches the old instance after it released the lock and the new one took
    // it, while Render still routes there: that stream's own wake-up is what
    // finds the takeover, so the stream is open at that moment.
    db = await createDatabase(admin);
    const old = await start({ IDLE_AFTER_MS: "1500" });
    await old.waitFor("log_suspended", 10_000);
    const next = await start(); // takes the free lock at once
    expect((await health(next.base)).status).toBe(200);
    const before = await logState(db.url);

    const opened = performance.now();
    const res = await fetch(`${old.base}/api/stream?symbol=ORBT`);
    expect(res.status).toBe(200);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain('"type":"hello"'); // really open

    // Watched, the old instance wakes, tries to retake the lock, stands down,
    // and closes the stream from its side.
    const ended = (async () => {
      for (;;) if ((await reader.read()).done) return performance.now() - opened;
    })();
    const endedAfter = await Promise.race([
      ended,
      sleep(5_000).then(() => {
        throw new Error(`the stream stayed open:\n${old.output()}`);
      }),
    ]);
    console.info(`the old instance's stream ended ${endedAfter.toFixed(0)} ms after it opened`);
    expect(endedAfter).toBeLessThan(2_000);
    expect(await old.waitFor("persistence_failed")).toMatchObject({ fatal: false, level: 40 });
    expect(old.child.exitCode).toBeNull();

    // It refuses everything else, including a new stream; it wrote nothing.
    expect((await fetch(`${old.base}/api/stream?symbol=ORBT`)).status).toBe(503);
    expect((await fetch(`${old.base}/api/session`, { method: "POST" })).status).toBe(503);
    expect((await health(old.base)).body).toMatchObject({ status: "stopping" });
    expect((await logState(db.url)).head).toBe(before.head);
    expect((await health(next.base)).status).toBe(200);

    old.signal("SIGTERM");
    expect((await exitWithin(old, 10_000)).code).toBe(0);
    next.signal("SIGTERM");
    expect((await exitWithin(next, 10_000)).code).toBe(0);
  }, 60_000);

  it("names its log connection marketlab/<instance>/<commit>, and says which RENDER_* variables it saw", async () => {
    db = await createDatabase(admin);
    const server = await start({
      RENDER_INSTANCE_ID: "srv-test-2zcfw",
      RENDER_GIT_COMMIT: "fa0a4bc1a64f242b42503924f661f8c0625c5a34",
    });
    const names = await withClient(db.url, async (client) => {
      const { rows } = await client.query<{ name: string }>(
        "SELECT application_name AS name FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()",
      );
      return rows.map((r) => r.name);
    });
    expect(names).toEqual(["marketlab/srv-test-2zcfw/fa0a4bc"]);
    expect(await server.waitFor("engine_ready")).toMatchObject({
      applicationName: "marketlab/srv-test-2zcfw/fa0a4bc",
      renderVariables: "RENDER_GIT_COMMIT,RENDER_INSTANCE_ID",
    });
  }, 60_000);

  it("a superseded instance lets go of the lock it retook to check the log", async () => {
    // Both instances idle: the old one wakes first, retakes the free lock,
    // finds the new one's entries and stands down. It must not keep the lock,
    // or the new one could never write again.
    db = await createDatabase(admin);
    const old = await start({ IDLE_AFTER_MS: "1500" });
    await old.waitFor("log_suspended", 10_000);
    const next = await start({ IDLE_AFTER_MS: "1500" });
    const token = await openGuest(next.base); // the new instance writes
    await next.waitFor("log_suspended", 10_000);
    expect(await writerLockHolders(db.url)).toBe(0);

    expect((await fetch(`${old.base}/api/session`, { method: "POST" })).status).toBe(503);
    await old.waitFor("persistence_failed");
    expect(await writerLockHolders(db.url)).toBe(0);

    // The new instance wakes and writes as usual.
    expect(await placeOrder(next.base, token, 1)).toBe(201);
    expect((await health(next.base)).status).toBe(200);
  }, 60_000);

  it("exits with code 1 once its successor is gone, so the platform restarts it", async () => {
    db = await createDatabase(admin);
    const old = await start({ SUCCESSOR_CHECK_MS: "500" });
    const next = await start();
    await old.waitFor("handover_completed");

    // While the successor holds the lock, the old instance only waits.
    await sleep(2_000);
    expect(old.child.exitCode).toBeNull();
    expect(old.events.map((e) => e.event)).not.toContain("successor_lost");
    expect(await writerLockHolders(db.url)).toBe(1); // checking never takes it

    // The successor dies without a shutdown; PostgreSQL frees its lock.
    next.child.kill("SIGKILL");
    const killed = Date.now();
    await next.exited;
    const exit = await exitWithin(old, 10_000);
    console.info(`the old instance exited ${String(exit.at - killed)} ms after its successor died`);
    expect(exit.code, describeExit(exit, old.output())).toBe(1);
    expect(await old.waitFor("successor_lost")).toMatchObject({ checks: 2, level: 50 });
    // Two checks 500 ms apart, after the successor's connection closed.
    expect(exit.at - killed).toBeLessThan(5_000);

    // Restarted, as the platform would, it takes the free lock and serves.
    const restarted = await start();
    expect(await restarted.waitFor("replay_verified")).toMatchObject({
      seq: (await logState(db.url)).head,
    });
    expect((await health(restarted.base)).status).toBe(200);
  }, 60_000);

  it("refuses to start on a pooled connection, at once and saying why", async () => {
    db = await createDatabase(admin);
    // Never resolved or connected to: the check comes first.
    const pooled = "postgresql://user:secret@ep-cool-name-a1b2c3d4-pooler.example.invalid/db";
    const server = await startServer({ databaseUrl: pooled, ready: false });
    servers.push(server);
    const exit = await exitWithin(server, 5_000);
    expect(exit.code, describeExit(exit, server.output())).toBe(1);
    expect(server.output()).toMatch(/pooler.*direct/i);
    expect(server.output()).not.toContain("secret");
  }, 60_000);

  it("stops at once if signalled while still waiting for the lock", async () => {
    db = await createDatabase(admin);
    await holdLock(db.url);
    const next = await startWaiting();
    const sent = next.signal("SIGTERM");
    const exit = await exitWithin(next, 10_000);
    expect(exit.code, describeExit(exit, next.output())).toBe(0);
    expect(exit.at - sent).toBeLessThan(2_000);
    expect(next.events.find((e) => e.event === "shutdown_completed")).toMatchObject({
      finalFlush: "not started",
    });
    expect(await writerLockHolders(db.url)).toBe(1); // still the holder's
  }, 60_000);
});
