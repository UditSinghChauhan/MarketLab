/**
 * Which process this is, as other processes see it. Every command-log
 * connection carries it as its PostgreSQL `application_name`, so a waiting
 * instance (and anyone looking at `pg_stat_activity`) can tell which instance
 * holds the writer lock, and from which build (ADR 0009).
 */

import { hostname } from "node:os";

/** PostgreSQL truncates `application_name` to NAMEDATALEN - 1 bytes. */
const MAX_BYTES = 63;
const PREFIX = "marketlab";

/** Characters PostgreSQL keeps as they are in `application_name` (printable ASCII); others become `_`. */
const clean = (value: string) => value.replace(/[^\w.-]/g, "_");

/**
 * `marketlab/<instance>/<commit>`: the instance is `RENDER_INSTANCE_ID` or
 * the host name; the commit is `RENDER_GIT_COMMIT`'s first 7 characters, or
 * `dev`. Too long, the instance loses characters from its start, so its
 * unique end and the commit survive.
 */
export function applicationName(env: NodeJS.ProcessEnv = process.env, host = hostname()): string {
  const instance = clean(env.RENDER_INSTANCE_ID || host || "unknown");
  const commit = clean(env.RENDER_GIT_COMMIT?.slice(0, 7) || "dev");
  const room = MAX_BYTES - PREFIX.length - commit.length - 2;
  return `${PREFIX}/${instance.length > room ? instance.slice(-room) : instance}/${commit}`;
}

/** The names (never the values) of the RENDER_* variables that are set, sorted. */
export function renderVariables(env: NodeJS.ProcessEnv = process.env): string {
  return Object.keys(env)
    .filter((name) => (name === "RENDER" || name.startsWith("RENDER_")) && env[name])
    .sort()
    .join(",");
}
