/**
 * PostgreSQL command log.
 *
 * - One dedicated connection, holding a session-level advisory lock, so only
 *   one engine process can ever write to the log. A second instance either
 *   fails at startup or, given a `LockWait`, waits a bounded time for the lock
 *   (a deploy, docs/adr/0009-deploys-with-a-single-writer.md). It reads and
 *   writes nothing in the log until it holds the lock.
 * - Handover. While it waits, that instance asks the holder for the lock with
 *   a `NOTIFY` on every attempt. The holder `LISTEN`s on the connection that
 *   holds the lock; asked, its host finishes its work and `handOver` releases
 *   the lock, says so with a `NOTIFY` that wakes the waiter at once, and checks
 *   that another process took it.
 * - While nobody uses the exchange, the host suspends the log: the lock is
 *   released and the connection closed, so the database can scale to zero.
 *   The next use reconnects, retakes the lock without waiting, and `resume`
 *   checks that nobody wrote to the session meanwhile
 *   (docs/adr/0007-idle-aware-persistence.md).
 * - (session_id, seq) is the primary key: the engine assigns gap-free sequence
 *   numbers, so a duplicate or out-of-order write is rejected by the database.
 * - Sessions older than seven days are pruned at startup and when a session
 *   rolls over.
 * - Each session keeps at most one engine snapshot, so startup replays only the
 *   entries written after it (docs/adr/0006-startup-budget-and-snapshots.md).
 */

import { randomUUID } from "node:crypto";

import { z } from "zod";

import {
  LockHeldError,
  LockWaitTimeoutError,
  LogHeadMovedError,
  parseEntry,
  retentionCutoff,
  type CommandLog,
  type HandoverOutcome,
  type LockHolder,
  type LogEntry,
  type Session,
  type StoredSnapshot,
} from "./types.js";

/** A notification as node-postgres delivers it. */
interface Notification {
  readonly channel: string;
  readonly payload?: string | undefined;
}

/**
 * The subset of `pg.Client` (and PGlite) this module uses. A connection with
 * neither way to receive notifications still works, but cannot answer a
 * handover request, as an instance from before handovers could not.
 */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
  /** PGlite: calls `callback` with the payload of each notification on `channel`. */
  listen?(channel: string, callback: (payload: string) => void): Promise<unknown>;
  /** node-postgres: once the connection has run `LISTEN`, each notification is an event. */
  on?(event: "notification", listener: (message: Notification) => void): unknown;
}

/**
 * Opens and closes the log's database connection. The log connects again
 * after it has been suspended, so a connection may be opened many times.
 */
export interface Connector<C extends Queryable> {
  connect(): Promise<C>;
  disconnect(connection: C): Promise<void>;
}

const LockRow = z.object({ locked: z.boolean() });
const HeldRow = z.object({ held: z.boolean() });
const HeadRow = z.object({ head: z.coerce.number() });
const SessionRow = z.object({
  id: z.coerce.number(),
  seed: z.number(),
  started_at: z.coerce.date(),
});
const IdRow = z.object({ id: z.coerce.number() });
const EntryRow = z.object({ entry: z.unknown() });
const SnapshotRow = z.object({ seq: z.number(), state_hash: z.string(), state: z.string() });

/** Runs a query and validates each row, so driver differences fail loudly. */
async function select<T>(db: Queryable, schema: z.ZodType<T>, text: string, params?: unknown[]) {
  const { rows } = await db.query(text, params);
  return rows.map((row) => schema.parse(row));
}

const WRITER_LOCK = 0x6d6c6162; // "mlab"

/**
 * The handover channel (ADR 0009). Payloads: `request <id>`, sent by a
 * process waiting for the writer lock, with an id of its own; `released`,
 * sent by the holder once it has let go. Notifications are per database, like
 * the lock.
 */
const HANDOVER_CHANNEL = "marketlab_handover";
const REQUEST = "request";
const RELEASED = "released";
/** How often a log that has released the lock checks whether another process took it. */
const HANDOVER_CHECK_MS = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The log's connection cannot `LISTEN`, so this process could never hear a
 * deploy ask for the log: typically a transaction-mode pooler (ADR 0009).
 */
export class NotificationsUnavailableError extends Error {
  override name = "NotificationsUnavailableError";
}

/** Options for opening the log, beyond waiting for the lock. */
export interface OpenOptions {
  /**
   * Refuse to open on a connection that cannot `LISTEN` for handover
   * requests (production), instead of opening one that could never hand over.
   */
  readonly requireNotifications?: boolean;
}

const LISTEN_HINT =
  "handovers need a direct connection to PostgreSQL, not a pooler (DEPLOYMENT.md)";

/**
 * Calls `handler` with the payload of every notification on the handover
 * channel; false if the connection cannot receive notifications.
 */
async function listen(db: Queryable, handler: (payload: string) => void): Promise<boolean> {
  if (db.listen) {
    await db.listen(HANDOVER_CHANNEL, handler);
    return true;
  }
  if (db.on) {
    db.on("notification", (message) => {
      if (message.channel === HANDOVER_CHANNEL) handler(message.payload ?? "");
    });
    await db.query(`LISTEN ${HANDOVER_CHANNEL}`);
    return true;
  }
  return false;
}

const notify = (db: Queryable, payload: string) =>
  db.query("SELECT pg_notify($1, $2)", [HANDOVER_CHANNEL, payload]);

/** True if a session other than `db`'s holds the writer lock on this database. */
async function lockHeldElsewhere(db: Queryable): Promise<boolean> {
  // A single bigint key is stored as classid (high 32 bits), objid (low) and objsubid 1.
  const [row] = await select(
    db,
    HeldRow,
    `SELECT EXISTS (
       SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND granted
          AND classid = 0 AND objid = $1 AND objsubid = 1
          AND pid <> pg_backend_pid()
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
     ) AS held`,
    [WRITER_LOCK],
  );
  return row?.held === true;
}

/**
 * True if any session holds the writer lock on this database. Reads only
 * `pg_locks`, a system view: it neither takes the lock nor touches a table,
 * so a process that does not own the log may call it (ADR 0009).
 */
export async function writerLockHeld(db: Queryable): Promise<boolean> {
  const [row] = await select(
    db,
    HeldRow,
    `SELECT EXISTS (
       SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory' AND granted
          AND classid = 0 AND objid = $1 AND objsubid = 1
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
     ) AS held`,
    [WRITER_LOCK],
  );
  return row?.held === true;
}

const MIGRATION = [
  `CREATE TABLE IF NOT EXISTS sessions (
     id          BIGSERIAL PRIMARY KEY,
     seed        INTEGER     NOT NULL,
     started_at  TIMESTAMPTZ NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS log_entries (
     session_id  BIGINT      NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
     seq         INTEGER     NOT NULL CHECK (seq > 0),
     entry       JSONB       NOT NULL,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (session_id, seq)
   )`,
  // TEXT, not JSONB: the state is read back whole and never queried.
  `CREATE TABLE IF NOT EXISTS snapshots (
     session_id  BIGINT      PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
     seq         INTEGER     NOT NULL CHECK (seq > 0),
     state_hash  TEXT        NOT NULL,
     state       TEXT        NOT NULL,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

/**
 * Deletes the sessions that started before the retention cutoff for `now`,
 * except the latest (the active one), at startup and at each rollover. The
 * cutoff is computed in milliseconds, as the memory log does: subtracting
 * days in SQL would follow the connection's time zone across daylight saving.
 */
async function pruneSessions(db: Queryable, now: number): Promise<void> {
  await db.query(
    "DELETE FROM sessions WHERE started_at < $1 AND id <> (SELECT MAX(id) FROM sessions)",
    [new Date(retentionCutoff(now))],
  );
}

async function tryWriterLock(db: Queryable): Promise<boolean> {
  const [lock] = await select(db, LockRow, "SELECT pg_try_advisory_lock($1) AS locked", [
    WRITER_LOCK,
  ]);
  return lock?.locked === true;
}

/** Takes the single-writer lock without waiting; throws if another session holds it. */
async function takeWriterLock(db: Queryable): Promise<void> {
  if (!(await tryWriterLock(db))) {
    throw new LockHeldError("Another engine process holds the command-log lock");
  }
}

/** How long startup may wait for another process to release the writer lock. */
export interface LockWait {
  /** Give up (with `LockWaitTimeoutError`) after this long. */
  readonly timeoutMs: number;
  /** Between attempts; default two seconds. */
  readonly pollMs?: number;
  /** Between `onWaiting` calls; default thirty seconds. The first call is at once. */
  readonly reportEveryMs?: number;
  /**
   * Called while waiting, with the time waited so far and the session that
   * holds the lock (null if it could not be read, or it was just released).
   */
  readonly onWaiting?: (waitedMs: number, holder: LockHolder | null) => void;
}

const HolderRow = z.object({
  application_name: z.string(),
  backend_start: z.coerce.date(),
});

/**
 * The session holding the writer lock on this database: `pg_locks` joined with
 * `pg_stat_activity`. Both are system views, so a process waiting for the lock
 * still touches no table (ADR 0009). Null if nobody holds it, or the lookup
 * fails: it only informs the `lock_waiting` report.
 */
async function lockHolder(db: Queryable): Promise<LockHolder | null> {
  try {
    const [row] = await select(
      db,
      HolderRow,
      `SELECT a.application_name, a.backend_start
         FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype = 'advisory' AND l.granted
          AND l.classid = 0 AND l.objid = $1 AND l.objsubid = 1
          AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND a.datname = current_database()
        LIMIT 1`,
      [WRITER_LOCK],
    );
    return row
      ? { applicationName: row.application_name, backendStart: row.backend_start.toISOString() }
      : null;
  } catch {
    return null;
  }
}

export class PostgresLog<C extends Queryable = Queryable> implements CommandLog {
  readonly kind = "postgres";
  /** True after a reconnect until `resume` has checked the log's head. */
  private headUnchecked = false;
  private connecting: Promise<C> | undefined;
  /** How long startup waited for the writer lock. */
  lockWaitedMs = 0;
  /** Tells this process's own handover requests apart from another's. */
  private readonly id = randomUUID();
  /** Connections already listening on the handover channel (PGlite reuses one). */
  private readonly listening = new WeakSet<C>();
  private handoverListener: (() => void) | undefined;
  /** While startup waits for the lock: wakes it to try again at once. */
  private wakeWaiter: (() => void) | undefined;
  /** The connection kept open during `handOver`, after the lock was released. */
  private handingOver: C | undefined;

  private constructor(
    private readonly connector: Connector<C>,
    /** The open connection, holding the writer lock; undefined while suspended. */
    private current: C | undefined,
    private readonly onClose: () => Promise<void>,
  ) {}

  /**
   * Opens the log on one connection it never closes itself (PGlite in tests).
   * Suspending only releases the writer lock.
   */
  static async open<D extends Queryable>(
    db: D,
    onClose: () => Promise<void> = () => Promise.resolve(),
  ): Promise<PostgresLog<D>> {
    return PostgresLog.start(
      { connect: () => Promise.resolve(db), disconnect: () => Promise.resolve() },
      onClose,
    );
  }

  /**
   * Opens the log through a connector: suspending releases the lock and
   * closes the connection, and the log connects again when it is next used.
   * Without `wait`, it fails at once if another process holds the lock.
   */
  static connect<D extends Queryable>(
    connector: Connector<D>,
    wait?: LockWait,
    options: OpenOptions = {},
  ): Promise<PostgresLog<D>> {
    return PostgresLog.start(connector, () => Promise.resolve(), wait, options);
  }

  /**
   * Connects, starts listening for handover requests, and takes the
   * single-writer lock (waiting for it if allowed); only then migrates the
   * schema and prunes old sessions.
   */
  private static async start<D extends Queryable>(
    connector: Connector<D>,
    onClose: () => Promise<void>,
    wait?: LockWait,
    options: OpenOptions = {},
  ): Promise<PostgresLog<D>> {
    const db = await connector.connect();
    const log = new PostgresLog(connector, undefined, onClose);
    try {
      let listening: boolean;
      try {
        listening = await log.listenOn(db);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new NotificationsUnavailableError(`LISTEN failed (${reason}): ${LISTEN_HINT}`);
      }
      if (!listening && options.requireNotifications) {
        throw new NotificationsUnavailableError(
          `This connection cannot receive notifications: ${LISTEN_HINT}`,
        );
      }
      log.lockWaitedMs = await log.acquire(db, wait);
      for (const statement of MIGRATION) await db.query(statement);
      await pruneSessions(db, Date.now());
    } catch (error) {
      await connector.disconnect(db);
      throw error;
    }
    log.current = db;
    return log;
  }

  /**
   * Takes the writer lock, polling with `pg_try_advisory_lock` (never blocking
   * in the database) until `wait.timeoutMs`. After each failed attempt it asks
   * the holder to hand the lock over. A notification reaches only the sessions
   * listening when it is sent, so it asks again on every attempt. A `released`
   * notification ends the pause early. Returns the milliseconds waited.
   */
  private async acquire(db: C, wait: LockWait | undefined): Promise<number> {
    const started = Date.now();
    let reportedAt = -Infinity;
    /** `releases`: how often a holder has said it let go; `wake` ends the current pause. */
    const signal: { releases: number; wake: () => void } = { releases: 0, wake: () => undefined };
    this.wakeWaiter = () => {
      signal.releases += 1;
      signal.wake();
    };
    try {
      for (;;) {
        const releases = signal.releases;
        if (await tryWriterLock(db)) return Date.now() - started;
        if (!wait) throw new LockHeldError("Another engine process holds the command-log lock");
        const waited = Date.now() - started;
        if (waited >= wait.timeoutMs) {
          throw new LockWaitTimeoutError(
            `Gave up after waiting ${String(waited)} ms for another engine process to release the command-log lock`,
          );
        }
        await notify(db, `${REQUEST} ${this.id}`);
        if (waited - reportedAt >= (wait.reportEveryMs ?? 30_000)) {
          reportedAt = waited;
          if (wait.onWaiting) wait.onWaiting(waited, await lockHolder(db));
        }
        if (signal.releases !== releases) continue; // it let go since this attempt began
        const pause = Math.min(wait.pollMs ?? 2_000, wait.timeoutMs - waited);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pause);
          signal.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        signal.wake = () => undefined;
      }
    } finally {
      this.wakeWaiter = undefined;
    }
  }

  /**
   * Listens on the handover channel on `db`, once per connection. False if
   * the connection has no way to receive notifications.
   */
  private async listenOn(db: C): Promise<boolean> {
    if (this.listening.has(db)) return true;
    this.listening.add(db);
    try {
      const listening = await listen(db, (payload) => {
        this.notified(db, payload);
      });
      if (!listening) this.listening.delete(db);
      return listening;
    } catch (error) {
      this.listening.delete(db);
      throw error;
    }
  }

  private notified(db: C, payload: string): void {
    if (payload === RELEASED) {
      this.wakeWaiter?.();
      return;
    }
    // Only the connection holding the lock answers, and never its own request.
    const request = payload.startsWith(`${REQUEST} `) && payload !== `${REQUEST} ${this.id}`;
    if (request && db === this.current) this.handoverListener?.();
  }

  onHandoverRequest(listener: () => void): void {
    this.handoverListener = listener;
  }

  /**
   * Releases the writer lock, tells waiting processes, and waits up to
   * `waitMs` for one of them to take it, checking `pg_locks` without
   * contending for the lock. A successor that took it ends the handover:
   * the connection is closed and the log never writes again (any use would
   * reconnect and find the lock held). If none did, the lock is taken back on
   * the same connection and the next `resume` checks the log's head, in case
   * one took it and let it go again. Until it ends, every other call fails
   * with `LockHeldError`. Rejects, with the connection closed, if a query
   * fails; PostgreSQL releases the lock with the connection.
   */
  async handOver(waitMs: number): Promise<HandoverOutcome> {
    const db = this.current;
    if (!db) throw new Error("The command log holds no lock to hand over");
    this.current = undefined;
    this.handingOver = db;
    let outcome: HandoverOutcome = "taken";
    try {
      await db.query("SELECT pg_advisory_unlock($1)", [WRITER_LOCK]);
      await notify(db, RELEASED);
      const deadline = Date.now() + waitMs;
      while (!(await lockHeldElsewhere(db))) {
        if (Date.now() >= deadline) {
          if (await tryWriterLock(db)) outcome = "kept";
          break;
        }
        await sleep(HANDOVER_CHECK_MS);
      }
    } catch (error) {
      this.handingOver = undefined;
      await this.connector.disconnect(db).catch(() => undefined);
      throw error;
    }
    this.handingOver = undefined;
    if (outcome === "kept") {
      this.current = db;
      this.headUnchecked = true;
    } else {
      await this.connector.disconnect(db);
    }
    return outcome;
  }

  get connected(): boolean {
    return this.current !== undefined;
  }

  /**
   * Releases the writer lock and closes the connection, so an idle database
   * can scale to zero without the connection being cut under the engine.
   */
  async suspend(): Promise<void> {
    const db = this.current;
    if (!db) return;
    this.current = undefined;
    try {
      await db.query("SELECT pg_advisory_unlock($1)", [WRITER_LOCK]);
    } finally {
      await this.connector.disconnect(db);
    }
  }

  /**
   * Reconnects and retakes the writer lock if the log was suspended, then
   * checks that the session still ends at `expectedSeq`, so no other process
   * wrote to it in between. A no-op once connected and checked.
   */
  async resume(sessionId: number, expectedSeq: number): Promise<void> {
    if (this.current && !this.headUnchecked) return;
    const db = await this.db();
    const [row] = await select(
      db,
      HeadRow,
      "SELECT COALESCE(MAX(seq), 0) AS head FROM log_entries WHERE session_id = $1",
      [sessionId],
    );
    const head = row?.head ?? 0;
    if (head !== expectedSeq) {
      // Another process wrote while this one was away: it owns the log now.
      // Let go of the lock this reconnect just took, or that process could
      // never retake it, and this one never answers a handover request.
      await this.suspend().catch(() => undefined);
      throw new LogHeadMovedError(
        `The command log changed while the engine was away: expected ${String(expectedSeq)} entries, found ${String(head)}`,
      );
    }
    this.headUnchecked = false;
  }

  /**
   * The open connection, reconnecting (and retaking the lock) after a suspend.
   * Callers that arrive while a reconnect is under way share it: a second
   * connection would find the lock taken by the first.
   */
  private db(): Promise<C> {
    if (this.handingOver) {
      return Promise.reject(
        new LockHeldError("The command log is being handed to another engine process"),
      );
    }
    if (this.current) return Promise.resolve(this.current);
    this.connecting ??= this.reconnect().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async reconnect(): Promise<C> {
    const db = await this.connector.connect();
    try {
      await this.listenOn(db);
      await takeWriterLock(db); // fail fast: never wait behind another writer
    } catch (error) {
      await this.connector.disconnect(db);
      throw error;
    }
    this.current = db;
    this.headUnchecked = true;
    return db;
  }

  async openSession(now: number, maxAgeMs: number, newSeed: number): Promise<Session> {
    const db = await this.db();
    const [latest] = await select(
      db,
      SessionRow,
      "SELECT id, seed, started_at FROM sessions ORDER BY id DESC LIMIT 1",
    );
    if (latest && now - latest.started_at.getTime() < maxAgeMs) {
      const rows = await select(
        db,
        EntryRow,
        "SELECT entry FROM log_entries WHERE session_id = $1 ORDER BY seq",
        [latest.id],
      );
      return {
        id: latest.id,
        seed: latest.seed,
        startedAt: latest.started_at.getTime(),
        entries: rows.map((r) => parseEntry(r.entry)),
      };
    }
    const [created] = await select(
      db,
      IdRow,
      "INSERT INTO sessions (seed, started_at) VALUES ($1, $2) RETURNING id",
      [newSeed, new Date(now)],
    );
    if (!created) throw new Error("Could not create a session");
    return { id: created.id, seed: newSeed, startedAt: now, entries: [] };
  }

  async append(sessionId: number, seq: number, entry: LogEntry): Promise<void> {
    const db = await this.db();
    await db.query("INSERT INTO log_entries (session_id, seq, entry) VALUES ($1, $2, $3)", [
      sessionId,
      seq,
      JSON.stringify(entry),
    ]);
  }

  async readEntries(sessionId: number, after: number, limit: number): Promise<LogEntry[]> {
    const rows = await select(
      await this.db(),
      EntryRow,
      "SELECT entry FROM log_entries WHERE session_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
      [sessionId, after, limit],
    );
    return rows.map((r) => parseEntry(r.entry));
  }

  async loadSnapshot(sessionId: number): Promise<StoredSnapshot | null> {
    const [row] = await select(
      await this.db(),
      SnapshotRow,
      "SELECT seq, state_hash, state FROM snapshots WHERE session_id = $1",
      [sessionId],
    );
    return row ? { seq: row.seq, stateHash: row.state_hash, state: row.state } : null;
  }

  async saveSnapshot(sessionId: number, snapshot: StoredSnapshot): Promise<void> {
    const db = await this.db();
    await db.query(
      `INSERT INTO snapshots (session_id, seq, state_hash, state) VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id) DO UPDATE
         SET seq = EXCLUDED.seq, state_hash = EXCLUDED.state_hash,
             state = EXCLUDED.state, created_at = now()`,
      [sessionId, snapshot.seq, snapshot.stateHash, snapshot.state],
    );
  }

  async pruneSessions(now: number): Promise<void> {
    await pruneSessions(await this.db(), now);
  }

  async close(): Promise<void> {
    const db = this.current;
    this.current = undefined;
    if (db) await this.connector.disconnect(db);
    await this.onClose();
  }
}
