import { z } from "zod";

const Env = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(8080),
  /** PostgreSQL connection string. Without it the command log is kept in memory. */
  DATABASE_URL: z.url().optional(),
  /** HMAC key for session tokens. Required in production. */
  TOKEN_SECRET: z.string().min(32).optional(),
  /** Milliseconds between simulated market ticks. */
  TICK_MS: z.coerce.number().int().min(100).default(600),
  /** Minutes of simulated history generated when a new session starts. */
  WARMUP_MINUTES: z.coerce.number().min(0).max(240).default(30),
  /** A session (one simulated trading day) is replaced after this many hours. */
  SESSION_HOURS: z.coerce.number().positive().default(24),
  /** Minutes between engine snapshots, which bound startup time. 0 turns them off. */
  SNAPSHOT_MINUTES: z.coerce
    .number()
    .min(0)
    .max(24 * 60)
    .default(10),
  /** Directory of the built web app to serve, if any. */
  WEB_DIST: z.string().optional(),
  /**
   * The site's public origin, for absolute URLs in link previews. Render sets
   * RENDER_EXTERNAL_URL on its own; PUBLIC_URL overrides it for a custom domain.
   */
  PUBLIC_URL: z.url().optional(),
  RENDER_EXTERNAL_URL: z.url().optional(),
  /**
   * The request header that carries the visitor's address, set by the proxy
   * in front of the service (for example `CF-Connecting-IP`), used to key rate
   * limits. Trust it only after checking that the proxy overwrites it
   * (DEPLOYMENT.md). Unset, no header is trusted: limits key on the connecting
   * address, which behind a proxy is the proxy's, shared by every visitor.
   */
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[\w-]+$/, "CLIENT_IP_HEADER must be a header name")
    .transform((name) => name.toLowerCase())
    .refine((name) => name !== "x-forwarded-for" && name !== "forwarded", {
      message:
        "CLIENT_IP_HEADER must name a header holding a single address; X-Forwarded-For and Forwarded are lists whose first entry the client can write",
    })
    .optional(),
  /**
   * Guest accounts one market session accepts. This bounds accounts only:
   * the snapshot and command log grow with orders (about 0.7 KB of snapshot
   * each, `npm run bench:guests`), which only the rate limit restrains.
   */
  MAX_GUESTS_PER_SESSION: z.coerce.number().int().min(1).default(500),
  /**
   * Milliseconds without stream clients or activity before the engine goes
   * idle and suspends its log (ADR 0007). Process tests shorten it; leave it
   * at five minutes otherwise.
   */
  IDLE_AFTER_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .default(5 * 60_000),
  /**
   * How long a starting instance waits for the previous one to hand over the
   * command log (a deploy, ADR 0009) before giving up with exit code 1: the
   * backstop for one that never answers. Under Render's 15-minute limit for a
   * new instance to become healthy.
   */
  LOCK_WAIT_MS: z.coerce
    .number()
    .int()
    .min(0)
    .max(15 * 60_000)
    .default(14 * 60_000),
  /**
   * Longest a graceful shutdown may take before the process gives up and
   * exits with code 1. Below Render's 30-second limit, after which it kills
   * the process without warning.
   */
  SHUTDOWN_DEADLINE_MS: z.coerce.number().int().min(1_000).max(29_000).default(20_000),
  /**
   * How often an instance that handed over the command log checks whether
   * its successor still holds it (ADR 0009). Process tests shorten it; leave
   * it at ten seconds otherwise.
   */
  SUCCESSOR_CHECK_MS: z.coerce.number().int().min(100).default(10_000),
  /** Multiplies every rate limit. The end-to-end suite raises it; leave it at 1 otherwise. */
  RATE_LIMIT_SCALE: z.coerce.number().positive().default(1),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type Config = z.infer<typeof Env> & { tokenSecret: string };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.parse(env);
  if (parsed.NODE_ENV === "production" && !parsed.TOKEN_SECRET) {
    throw new Error("TOKEN_SECRET must be set (at least 32 characters) in production");
  }
  return {
    ...parsed,
    tokenSecret: parsed.TOKEN_SECRET ?? "development-only-secret-do-not-use-in-prod",
  };
}
