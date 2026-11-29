/**
 * A handover needs the lock's connection to hear `NOTIFY` (ADR 0009). On a
 * connection that cannot `LISTEN` (a transaction-mode pooler), the old
 * instance would never hear a deploy ask for the log; production refuses to
 * start on one, with an error that says why, rather than waiting silently.
 */

import { describe, expect, it, vi } from "vitest";

import { NotificationsUnavailableError, PostgresLog, type Queryable } from "./postgres.js";

/** A connection that grants the lock and answers every other query with no rows. */
function fakeConnection(options: { listen: "works" | "fails" | "missing" }) {
  const queries: string[] = [];
  const db: Queryable = {
    query: (text) => {
      queries.push(text);
      if (text.startsWith("LISTEN") && options.listen === "fails") {
        return Promise.reject(new Error("LISTEN is not supported in transaction pooling mode"));
      }
      if (text.includes("pg_try_advisory_lock"))
        return Promise.resolve({ rows: [{ locked: true }] });
      return Promise.resolve({ rows: [] });
    },
    ...(options.listen === "missing" ? {} : { on: () => undefined }),
  };
  const disconnect = vi.fn(() => Promise.resolve());
  return { db, queries, connector: { connect: () => Promise.resolve(db), disconnect } };
}

describe("a log connection that cannot LISTEN", () => {
  it("fails startup with an error that names the cause, before taking the lock", async () => {
    const { connector, queries } = fakeConnection({ listen: "fails" });
    const opened = PostgresLog.connect(connector, undefined, { requireNotifications: true });
    await expect(opened).rejects.toBeInstanceOf(NotificationsUnavailableError);
    await expect(opened).rejects.toThrow(/LISTEN failed.*direct connection/);
    expect(queries.some((q) => q.includes("pg_try_advisory_lock"))).toBe(false);
    expect(connector.disconnect).toHaveBeenCalledOnce();
  });

  it("fails startup when required and the driver cannot receive notifications at all", async () => {
    const { connector } = fakeConnection({ listen: "missing" });
    await expect(
      PostgresLog.connect(connector, undefined, { requireNotifications: true }),
    ).rejects.toBeInstanceOf(NotificationsUnavailableError);
  });

  it("still opens where notifications are not required and not available (tests)", async () => {
    const { connector } = fakeConnection({ listen: "missing" });
    const log = await PostgresLog.connect(connector);
    expect(log.connected).toBe(true);
  });
});
