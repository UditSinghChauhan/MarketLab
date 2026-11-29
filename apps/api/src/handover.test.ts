/**
 * Deploys while someone is on the site (docs/adr/0009-deploys-with-a-single-writer.md).
 *
 * The new instance asks the old one for the command log; the old one refuses
 * new work, finishes what is queued, logs and snapshots everything, ends its
 * streams, releases the lock and stands down. Engine hosts in one process play
 * both instances. Their market clocks are driven by hand with fake clocks;
 * waiting for the lock is real time.
 *
 * The cases with two writers need TEST_DATABASE_URL and are skipped without
 * it: PGlite has a single connection, so it cannot show two writers.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApp } from "./app.js";
import {
  EngineHost,
  HandingOverError,
  HostUnavailableError,
  IDLE_AFTER_MS,
  type HostOptions,
} from "./host.js";
import { INSTRUMENTS } from "./instruments.js";
import { PostgresLog, writerLockHeld, type Connector, type Queryable } from "./log/postgres.js";
import {
  LockHeldError,
  LockWaitTimeoutError,
  type CommandLog,
  type HandoverOutcome,
  type LockHolder,
} from "./log/types.js";
import { StreamHub } from "./stream.js";
import { watchSuccessor } from "./successor.js";
import { CountingLog, buy, clock, hostOptions, pgliteLog, testConfig } from "./test/fixtures.js";
import {
  createDatabase,
  eventually,
  loggedCommands,
  testDatabaseUrl,
  withClient,
  type TestDatabase,
} from "./test/process.js";

const TICK_MS = 600;
const MINUTE = 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Seen {
  readonly event: string;
  /** `performance.now()` when it was emitted. */
  readonly at: number;
  readonly fields: Readonly<Record<string, unknown>>;
}

const hosts: EngineHost[] = [];
afterEach(() => {
  for (const host of hosts) host.stopClock();
  hosts.length = 0;
});

/**
 * An engine host on `log`, with snapshots on, recording its lifecycle events,
 * and a `beat` that advances its fake clock one market tick at a time.
 */
async function instance(log: CommandLog, start?: number, extra: Partial<HostOptions> = {}) {
  const time = clock(start);
  const events: Seen[] = [];
  const options: HostOptions = {
    ...hostOptions(log, time.now),
    snapshotMs: 10 * MINUTE,
    warmupTicks: 50,
    onEvent: (event, fields) => {
      events.push({ event, at: performance.now(), fields: { ...fields } });
    },
    ...extra,
  };
  const host = await EngineHost.start(options);
  hosts.push(host);
  const beat = async (ms: number) => {
    for (let t = 0; t < ms; t += TICK_MS) {
      time.advance(TICK_MS);
      await host.clockTick();
    }
  };
  const seen = (event: string) => events.find((e) => e.event === event);
  const waitFor = async (event: string, ms = 10_000): Promise<Seen> => {
    await eventually(() => Promise.resolve(seen(event) !== undefined), ms, event);
    const found = seen(event);
    if (!found) throw new Error(`no ${event}`);
    return found;
  };
  return { host, time, events, options, beat, waitFor };
}

const names = (events: readonly Seen[]) => events.map((e) => e.event);

/** A memory log that asks its host for a handover on demand, and settles it when told. */
class AskedLog extends CountingLog {
  handOvers = 0;
  private settle: ((outcome: HandoverOutcome) => void) | undefined;

  /** What a waiting instance's request does. */
  ask(): void {
    this.handoverListener?.();
  }

  override handOver(): Promise<HandoverOutcome> {
    this.handOvers += 1;
    return new Promise((resolve) => {
      this.settle = resolve;
    });
  }

  answer(outcome: HandoverOutcome): void {
    this.settle?.(outcome);
  }
}

describe("handover over HTTP", () => {
  it("answers 503 with Retry-After while handing over, then refuses everything", async () => {
    const log = new AskedLog();
    const { host, waitFor } = await instance(log);
    const hub = new StreamHub(host, INSTRUMENTS);
    host.watch(() => hub.size);
    hub.start();
    const app = await buildApp({
      config: testConfig(),
      host,
      hub,
      instruments: INSTRUMENTS,
      persistence: "memory",
    });
    const { token } = (await app.inject({ method: "POST", url: "/api/session" })).json<{
      token: string;
    }>();
    const order = () =>
      app.inject({
        method: "POST",
        url: "/api/orders",
        headers: { authorization: `Bearer ${token}` },
        payload: { symbol: "ORBT", side: "buy", type: "market", qty: 1 },
      });
    expect((await order()).statusCode).toBe(201);
    let streamsEnded = 0;
    host.onHandover(() => {
      streamsEnded += 1;
    });

    log.ask();
    await eventually(() => Promise.resolve(log.handOvers === 1), 2_000, "the lock to be released");
    expect(streamsEnded).toBe(1); // before the lock was released

    const refused = await order();
    expect(refused.statusCode).toBe(503);
    expect(refused.headers["retry-after"]).toBe("2");
    const { error } = refused.json<{ error: { code: string; message: string } }>();
    // Refused before it reached the engine: a client knows it was not placed.
    expect(error.code).toBe("handing_over");
    expect(error.message).toContain("moving to a new server");
    expect((await app.inject({ method: "POST", url: "/api/session" })).statusCode).toBe(503);
    expect((await app.inject("/api/replay")).statusCode).toBe(503);
    const health = await app.inject("/api/health");
    expect(health.statusCode).toBe(503);
    expect(health.json()).toMatchObject({
      status: "stopping",
      reason: "handing the command log to a new instance",
    });
    log.ask(); // the new instance asks again on every attempt: ignored
    expect(log.handOvers).toBe(1);

    log.answer("taken");
    await waitFor("handover_completed");
    expect(host.superseded).toBe(true);
    expect(host.handingOver).toBe(true); // it never serves again
    expect((await order()).statusCode).toBe(503);
    expect((await app.inject("/api/health")).json()).toMatchObject({
      status: "stopping",
      reason: "another instance owns the command log",
    });
    expect(await host.stop()).toBe("handed-over");
    hub.stop();
    await app.close();
  });

  /** A built web app: the page and one asset. */
  function webDist(): string {
    const dist = mkdtempSync(path.join(tmpdir(), "marketlab-web-"));
    mkdirSync(path.join(dist, "assets"));
    writeFileSync(
      path.join(dist, "index.html"),
      '<!doctype html><html><head><title>MarketLab</title></head><body><div id="root"></div></body></html>',
    );
    writeFileSync(path.join(dist, "assets", "app.js"), 'console.log("app")');
    return dist;
  }

  /**
   * Visitors keep getting the app, which shows its own "reconnecting" or
   * "starting" state, instead of a JSON error page; only the API is refused.
   */
  it.each(["handing over", "handed over", "shutting down"] as const)(
    "keeps serving the web app while %s, and refuses only the API",
    async (state) => {
      const log = new AskedLog();
      const { host, waitFor } = await instance(log);
      const hub = new StreamHub(host, INSTRUMENTS);
      host.watch(() => hub.size);
      const lifecycle = { draining: false };
      const app = await buildApp({
        config: { ...testConfig(), WEB_DIST: webDist() },
        host,
        hub,
        instruments: INSTRUMENTS,
        persistence: "memory",
        lifecycle,
      });
      const { token } = (await app.inject({ method: "POST", url: "/api/session" })).json<{
        token: string;
      }>();

      if (state === "shutting down") {
        lifecycle.draining = true;
      } else {
        log.ask();
        await eventually(() => Promise.resolve(log.handOvers === 1), 2_000, "the handover");
        if (state === "handed over") {
          log.answer("taken");
          await waitFor("handover_completed");
        }
      }

      for (const url of ["/", "/terminal/ORBT", "/replay", "/assets/app.js"]) {
        const page = await app.inject(url);
        expect(page.statusCode, url).toBe(200);
        expect(page.headers.connection, url).toBe("close");
      }
      expect((await app.inject("/")).headers["content-type"]).toContain("text/html");

      for (const request of [
        {
          method: "POST",
          url: "/api/orders",
          payload: { symbol: "ORBT", side: "buy", type: "market", qty: 1 },
        },
        { method: "POST", url: "/api/session" },
        { method: "GET", url: "/api/markets" },
        { method: "GET", url: "/api/replay" },
        { method: "GET", url: "/api/stream?symbol=ORBT" },
        { method: "GET", url: "/api/no-such-endpoint" },
      ] as const) {
        const refused = await app.inject({
          ...request,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(refused.statusCode, request.url).toBe(503);
        expect(refused.headers["retry-after"], request.url).toBe("2");
        expect(refused.json<{ error: { code: string } }>().error.code, request.url).toBe(
          "handing_over",
        );
      }
      const health = await app.inject("/api/health");
      expect(health.statusCode).toBe(503);
      expect(health.json()).toMatchObject({ status: "stopping" });

      hub.stop();
      await app.close();
    },
  );

  it("still answers 'unavailable' when the log failed: the outcome may be unknown", async () => {
    const log = new CountingLog();
    const { host } = await instance(log);
    const hub = new StreamHub(host, INSTRUMENTS);
    const app = await buildApp({
      config: testConfig(),
      host,
      hub,
      instruments: INSTRUMENTS,
      persistence: "memory",
    });
    const { token } = (await app.inject({ method: "POST", url: "/api/session" })).json<{
      token: string;
    }>();
    vi.spyOn(log, "append").mockRejectedValueOnce(new Error("connection lost"));
    const failed = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${token}` },
      payload: { symbol: "ORBT", side: "buy", type: "market", qty: 1 },
    });
    expect(failed.statusCode).toBe(503);
    expect(failed.json<{ error: { code: string } }>().error.code).toBe("unavailable");
    await app.close();
  });
});

describe("handover on PostgreSQL (PGlite)", () => {
  it("takes the log back and carries on if nobody takes it", async () => {
    const { log, db } = await pgliteLog();
    const a = await instance(log, undefined, { handoverWaitMs: 300 });
    const guest = await a.host.openGuest();
    await a.host.submit(buy(guest, "ORBT", 5));
    await a.beat(5_000); // ticks not yet logged

    // Asked by a process that then never takes the lock: it died, or it was
    // not a deploy at all.
    const asked = a.host.sequence;
    await db.query("SELECT pg_notify('marketlab_handover', 'request someone-else')");
    const abandoned = await a.waitFor("handover_abandoned");
    expect(abandoned.fields).toMatchObject({ reason: "nobody took the log" });
    expect(names(a.events)).toContain("handover_started");
    expect(names(a.events)).not.toContain("handover_completed");
    expect(a.host.handingOver).toBe(false);
    expect(a.host.superseded).toBe(false);
    expect(a.host.healthy).toBe(true);
    expect(abandoned.fields.seq).toBe(asked + 1); // it logged the pending ticks first

    // It serves again, on the lock it took back.
    await a.host.submit(buy(guest, "SOLR", 3));
    await a.beat(5_000);
    await a.host.stop();
    const restarted = await EngineHost.start({ ...a.options, snapshotMs: 0 });
    expect(restarted.sequence).toBe(a.host.sequence);
    expect(restarted.exchange.stateHash()).toBe(a.host.exchange.stateHash());
  }, 60_000);

  it("a superseded host notices that its successor is gone: the lock free on two checks in a row", async () => {
    const { log, db } = await pgliteLog();
    const a = await instance(log);
    await a.beat(IDLE_AFTER_MS + TICK_MS); // A suspends its log
    const bLog = await PostgresLog.open(db);
    const b = await instance(bLog, a.time.now());
    await b.host.openGuest(); // B writes
    a.host.watch(() => 1);
    await a.beat(TICK_MS); // A wakes and finds B's entry
    expect(a.host.superseded).toBe(true);

    const checks: boolean[] = [];
    const onLost = vi.fn();
    const watch = watchSuccessor({
      lockHeld: async () => {
        const held = await writerLockHeld(db);
        checks.push(held);
        return held;
      },
      everyMs: 20,
      onLost,
    });
    await eventually(() => Promise.resolve(checks.length >= 5), 5_000, "five checks");
    expect(checks.every(Boolean)).toBe(true); // B holds it; A let go of its own
    expect(onLost).not.toHaveBeenCalled();

    await bLog.suspend(); // B is gone: nothing holds the lock
    await eventually(() => Promise.resolve(onLost.mock.calls.length > 0), 5_000, "onLost");
    expect(checks.slice(-2)).toEqual([false, false]);
    expect(onLost).toHaveBeenCalledWith(2);
    const after = checks.length;
    await sleep(100);
    expect(checks.length).toBe(after); // it stopped checking
    expect(onLost).toHaveBeenCalledOnce();
    watch.stop();
  }, 60_000);

  it("ignores a request while the log is suspended: the lock is already free", async () => {
    const log = new AskedLog();
    const a = await instance(log);
    await a.beat(IDLE_AFTER_MS + TICK_MS);
    expect(log.connected).toBe(false);
    log.ask();
    expect((await a.waitFor("handover_abandoned")).fields).toMatchObject({
      reason: "the log was already released (idle)",
    });
    expect(log.handOvers).toBe(0);
    expect(a.host.handingOver).toBe(false);
  });
});

describe("watchSuccessor", () => {
  /** A watcher fed one answer per check; resolves once `answers` are used up. */
  function feed(answers: (boolean | Error)[]) {
    const onLost = vi.fn();
    const onError = vi.fn();
    let used = 0;
    let finish = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const watch = watchSuccessor({
      lockHeld: () => {
        const answer = answers[used] ?? true;
        used += 1;
        if (used >= answers.length) setTimeout(finish, 20);
        return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
      },
      everyMs: 1,
      onLost: (checks) => {
        onLost(checks);
        finish();
      },
      onError,
    });
    void done.then(() => {
      watch.stop();
    });
    return { done, onLost, onError };
  }

  it("needs two free checks in a row: a held one in between starts again", async () => {
    const { done, onLost } = feed([false, true, false, true, false, true]);
    await done;
    expect(onLost).not.toHaveBeenCalled();
  });

  it("counts a failed check as not free, and says so", async () => {
    const failure = new Error("connection refused");
    const { done, onLost, onError } = feed([false, failure, false, true]);
    await done;
    expect(onLost).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it("fires once after two free checks", async () => {
    const { done, onLost } = feed([true, false, false]);
    await done;
    expect(onLost).toHaveBeenCalledExactlyOnceWith(2);
  });
});

describe.skipIf(!testDatabaseUrl)("handover between two instances on PostgreSQL", () => {
  const admin = testDatabaseUrl ?? "";
  let db: TestDatabase | undefined;
  type Client = Queryable & { end(): Promise<void> };
  const clients = new Set<Client>();

  afterEach(async () => {
    for (const host of hosts) host.stopClock();
    await Promise.all([...clients].map((client) => client.end().catch(() => undefined)));
    clients.clear();
    await db?.drop();
    db = undefined;
  });

  /**
   * Connections to `url`, each closed after the test. With `notifications:
   * false` a connection cannot hear a handover request, as an instance from
   * before handovers could not. `gate` runs before each query, to hold one.
   */
  function connector(
    url: string,
    options: { notifications?: boolean; gate?: (text: string) => Promise<void> } = {},
  ): Connector<Client> {
    return {
      connect: async () => {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        const wrapped: Client = {
          query: async (text, params) => {
            await options.gate?.(text);
            return client.query(text, params);
          },
          end: () => client.end(),
          ...(options.notifications === false
            ? {}
            : { on: (event, listener) => client.on(event, listener) }),
        };
        clients.add(wrapped);
        return wrapped;
      },
      disconnect: async (client) => {
        clients.delete(client);
        await client.end();
      },
    };
  }

  /** Holds the first query matching `match` after `arm()`, until `release()`. */
  function hold(match: (text: string) => boolean) {
    let armed = false;
    let arrive = (): void => undefined;
    let release = (): void => undefined;
    const reached = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      arm: () => {
        armed = true;
      },
      reached,
      release: () => {
        release();
      },
      gate: async (text: string) => {
        if (!armed || !match(text)) return;
        armed = false;
        arrive();
        await gate;
      },
    };
  }

  /** The latest session's log sequence numbers, in order. */
  const sequence = (url: string) =>
    withClient(url, async (client) => {
      const { rows } = await client.query<{ seq: number }>(
        "SELECT seq FROM log_entries WHERE session_id = (SELECT MAX(id) FROM sessions) ORDER BY seq",
      );
      return rows.map((r) => r.seq);
    });
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it("an instance from before handovers never answers: with a watcher, B waits until LOCK_WAIT_MS", async () => {
    // The failed deploys of #30-#33: A has a watcher (the landing page's hero
    // holds a stream), so it never goes idle and never releases the lock. An
    // instance that cannot hear the request still behaves so; LOCK_WAIT_MS is
    // the backstop.
    db = await createDatabase(admin);
    const a = await instance(
      await PostgresLog.connect(connector(db.url, { notifications: false })),
    );
    a.host.watch(() => 1);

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
    expect(a.host.active).toBe(true);
    expect(a.host.healthy).toBe(true);
    expect(names(a.events)).not.toContain("handover_started");
  }, 30_000);

  it("a waiting instance names the lock's holder: its application_name and when it connected", async () => {
    db = await createDatabase(admin);
    const holder = new pg.Client({
      connectionString: db.url,
      application_name: "marketlab/srv-old-abcde/7e0a08c",
    });
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [0x6d6c6162]);

      const reports: { waitedMs: number; holder: LockHolder | null }[] = [];
      await expect(
        PostgresLog.connect(connector(db.url), {
          timeoutMs: 1_000,
          pollMs: 200,
          reportEveryMs: 400,
          onWaiting: (waitedMs, lockHolder) => {
            reports.push({ waitedMs, holder: lockHolder });
          },
        }),
      ).rejects.toBeInstanceOf(LockWaitTimeoutError);

      expect(reports.length).toBeGreaterThanOrEqual(2);
      const { rows } = await holder.query<{ started: Date }>(
        "SELECT backend_start AS started FROM pg_stat_activity WHERE pid = pg_backend_pid()",
      );
      for (const report of reports) {
        expect(report.holder).toEqual({
          applicationName: "marketlab/srv-old-abcde/7e0a08c",
          backendStart: rows[0]?.started.toISOString(),
        });
      }
    } finally {
      await holder.end();
    }
  }, 30_000);

  it("hands over within seconds while A has a watcher: one writer, nothing lost, same state", async () => {
    db = await createDatabase(admin);
    const a = await instance(await PostgresLog.connect(connector(db.url)));
    a.host.watch(() => 1);
    const guest = await a.host.openGuest();
    await a.host.submit(buy(guest, "ORBT", 5));
    await a.beat(2 * MINUTE);
    await a.host.submit(buy(guest, "SOLR", 3));
    await a.beat(10_000); // ticks not yet logged

    // B starts as a deploy's new instance does, polling every 2 seconds.
    const asked = performance.now();
    const bLog = await PostgresLog.connect(connector(db.url), { timeoutMs: 10_000 });
    const b = await instance(bLog, a.time.now());
    const ready = performance.now();
    const started = await a.waitFor("handover_started");
    const completed = await a.waitFor("handover_completed");
    console.info(
      `B ready ${(ready - asked).toFixed(0)} ms after asking; A refused work for ${(ready - started.at).toFixed(0)} ms until B was ready; A's handover took ${String(completed.fields.ms)} ms`,
    );
    expect(ready - asked).toBeLessThan(5_000);
    // Woken by A's "released" notification, not by its next 2-second attempt.
    expect(bLog.lockWaitedMs).toBeLessThan(1_500);

    // A logged everything, its pending ticks included, and stored a final
    // snapshot at its last entry. B restored it, replayed nothing, and has
    // exactly A's final state.
    const last = completed.fields;
    expect(Number(last.seq)).toBeGreaterThan(Number(started.fields.seq)); // the pending ticks
    expect((await b.waitFor("replay_verified")).fields).toMatchObject({
      seq: last.seq,
      snapshotSeq: last.seq,
      entries: 0,
      stateHash: last.stateHash,
    });
    expect(b.host.exchange.stateHash()).toBe(last.stateHash);
    expect(b.host.data.ordersOf(guest)).toHaveLength(2);
    expect(await sequence(db.url)).toEqual(upTo(Number(last.seq))); // no gap, nothing twice

    // A refuses everything and writes nothing more, even on shutdown.
    expect(a.host.superseded).toBe(true);
    await expect(a.host.submit(buy(guest, "ORBT", 1))).rejects.toBeInstanceOf(HostUnavailableError);
    await expect(a.host.openGuest()).rejects.toBeInstanceOf(HostUnavailableError);
    await expect(a.host.checkpoint()).rejects.toBeInstanceOf(HostUnavailableError);
    await expect(a.host.readEntries(0, 10)).rejects.toBeInstanceOf(HostUnavailableError);
    await a.beat(MINUTE);
    expect(await a.host.stop()).toBe("handed-over");
    expect(await sequence(db.url)).toEqual(upTo(Number(last.seq)));

    // B is the writer now, and carries on from A's last entry.
    expect((await b.host.submit(buy(guest, "ORBT", 2))).ok).toBe(true);
    expect(await sequence(db.url)).toEqual(upTo(Number(last.seq) + 1));
  }, 30_000);

  it("a command queued before the request completes on A; one sent during the handover is refused, unapplied", async () => {
    db = await createDatabase(admin);
    const held = hold((text) => text.startsWith("INSERT INTO log_entries"));
    const a = await instance(await PostgresLog.connect(connector(db.url, { gate: held.gate })));
    a.host.watch(() => 1);
    const guest = await a.host.openGuest();

    held.arm();
    const queued = a.host.submit(buy(guest, "ORBT", 4)); // its log write is held
    await held.reached;
    const bLog = PostgresLog.connect(connector(db.url), { timeoutMs: 10_000 });
    await a.waitFor("handover_started");

    // Arriving now, during the handover: refused at once, never queued.
    await expect(a.host.submit(buy(guest, "SOLR", 2))).rejects.toBeInstanceOf(HandingOverError);
    await expect(a.host.openGuest()).rejects.toBeInstanceOf(HandingOverError);
    expect(a.host.healthy).toBe(true);

    held.release();
    expect((await queued).ok).toBe(true); // completed and logged on A
    const b = await instance(await bLog, a.time.now());
    const last = (await a.waitFor("handover_completed")).fields;

    // The queued order is in the log once and in B's state; the refused one is nowhere.
    expect(await loggedCommands(db.url)).toEqual([{ kind: "place", qty: 4 }]);
    expect(b.host.data.ordersOf(guest)).toHaveLength(1);
    expect(b.host.exchange.stateHash()).toBe(last.stateHash);
    expect(await sequence(db.url)).toEqual(upTo(Number(last.seq)));
  }, 30_000);

  it("the idle path is unchanged: B takes a released lock at once, and A stands down on waking", async () => {
    db = await createDatabase(admin);
    const onSuperseded = vi.fn();
    const onFatal = vi.fn();
    const aLog = await PostgresLog.connect(connector(db.url));
    const a = await instance(aLog, undefined, { onSuperseded, onFatal });
    await a.beat(IDLE_AFTER_MS + TICK_MS); // nobody watching: it suspends the log
    expect(aLog.connected).toBe(false);
    const suspendedAt = a.host.sequence;

    const bLog = await PostgresLog.connect(connector(db.url), { timeoutMs: 10_000 });
    expect(bLog.lockWaitedMs).toBeLessThan(1_000); // never had to ask
    const b = await instance(bLog, a.time.now());
    expect((await b.waitFor("replay_verified")).fields).toMatchObject({ seq: suspendedAt });
    expect(names(a.events)).not.toContain("handover_started");

    a.host.watch(() => 1); // a visitor reaches A
    await a.beat(TICK_MS);
    expect(onSuperseded).toHaveBeenCalledOnce();
    expect(onSuperseded.mock.calls[0]?.[0]).toBeInstanceOf(LockHeldError);
    expect(onFatal).not.toHaveBeenCalled();
    expect(await a.host.stop()).toBe("owned-elsewhere");
    expect(await sequence(db.url)).toEqual(upTo(suspendedAt));
  }, 30_000);
});
