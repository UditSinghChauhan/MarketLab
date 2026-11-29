# ADR 0009 — Deploys with a single writer

- Status: Accepted
- Date: 2026-11-20
- Amended: 2026-11-29. Deferral until idle became a cooperative handover,
  after the deploys of #30–#33 failed in production. Later the same day:
  pages served during a handover, a `handing_over` error code, recovery from
  a dead successor, the lock holder named in `lock_waiting`, and no pooled
  connections.

## Context

The engine is a single writer: one process holds a PostgreSQL advisory lock
while it writes the command log (ADR 0004), and releases it only while the
exchange is idle (ADR 0007).

A Render deploy overlaps two processes. This design assumes the following
platform behaviour. Items 1 and 2 have since been seen in production. Item 3
turned out different: the old instance stops at the switch, not 60 seconds
later (see "Production record, 2026-11-29"):

1. Render starts the new instance while the old one keeps serving.
2. It routes traffic to the new instance only once `/api/health` answers 200,
   and gives up on the deploy if that does not happen within 15 minutes.
3. The old instance gets `SIGTERM` 60 seconds after the switch.

The 15-minute and 60-second figures below come from these assumptions.

Before this ADR, a new instance that found the lock taken exited at startup.
Measured on the built server: exit code 1 after 238 ms, never listening, with
"Another engine process holds the command-log lock".

### The first decision, and how it failed in production

The first version of this ADR (2026-11-20) made the new instance **wait until
the old one went idle**. Idle meant five minutes with no stream client and no
order, after which the old instance released the lock. It assumed that "a
deploy made while someone is on the site finishes only after they leave".

That assumption failed in production. The production deploys of #30, #31, #32
and #33 all failed after about 14 minutes 50 seconds. That is consistent with
`LOCK_WAIT_MS` (14 minutes) running out, plus the build and the process
start. The cause, confirmed in the code:

- the landing page's hero opens an event stream as soon as the exchange is
  ready (`apps/web/src/landing/HeroDemo.tsx`), and nothing closes it while
  the page stays open, including in a background tab;
- every stream is a watcher (`host.watch(() => hub.size)`), and a host with a
  watcher is active (`EngineHost.active`), so it never suspends its log;
- suspending was the only way the old instance released the lock, so the new
  one polled until `LOCK_WAIT_MS` and exited with code 1.

One open tab therefore blocked every deploy. It is reproduced in
`apps/api/src/handover.test.ts`: host A has a watcher, so host B never gets the
lock. The old instance cannot be made to stop from outside. The platform gives
the new instance no way to signal it, and taking the lock away is unsafe (see
Alternatives). So the old instance has to agree to stop.

## Decision

**A new instance asks the old one for the command log. The old one finishes
its work, stores a final snapshot, ends its streams, releases the lock and
stands down. At no moment do two processes write.**

### The new instance

- **Listen at once.** The port opens before anything else. Until the lock is
  held and the log replayed, `/api/health` answers
  `503 {"status":"starting","reason":…}`, with the reason "waiting for the
  previous instance", then "replaying the command log". Every other request
  gets `503`. Health never queries the database. The same server is then
  handed to the app, so the port never closes in between
  (`apps/api/src/starting.ts`).
- **Ask for the lock.** It tries `pg_try_advisory_lock` every 2 seconds.
  After each failed attempt it sends `NOTIFY marketlab_handover` with the
  payload `request <id>`, where the id is its own. A notification reaches
  only sessions that are listening when it is sent, so it asks again on every
  attempt. It also `LISTEN`s on that channel. A `released` notification ends
  its pause, so it tries again at once instead of up to 2 seconds later. It
  logs `lock_waiting` at once and then every 30 seconds, naming the current
  holder's `application_name` and `backend_start`. Every log connection sets
  `application_name` to `marketlab/<instance>/<commit>` (`RENDER_INSTANCE_ID`
  or the host name; the first 7 characters of `RENDER_GIT_COMMIT`, or `dev`),
  so the report says which instance, and which build, holds the lock. Until it
  holds the lock it touches no table: no read, no write, no migration
  (`apps/api/src/log/postgres.ts`). The holder lookup reads `pg_locks` joined
  with `pg_stat_activity`, filtered to `current_database()`. Both are system
  views, so this still holds.
- **Give up in time.** After `LOCK_WAIT_MS` (default 14 minutes, under
  Render's 15) it logs `lock_waiting` with `gaveUp: true` and exits with code
  1. The deploy fails and the old instance keeps serving, untouched. This is
     now a backstop, for an old instance that never answers: one from before
     handovers.
- **Take over.** Holding the lock, it restores the old instance's final
  snapshot, replays the entries after it (normally none) and turns healthy.

### The old instance (`EngineHost.handOver`)

The lock's own connection `LISTEN`s on `marketlab_handover`. Asked, while it
holds the lock, the host:

1. **refuses new work at once.** Orders, cancels, new guests and replay reads
   fail with `HandingOverError`, before they reach the write queue, so they
   are never applied or logged. The app answers
   `503 {"error":{"code":"handing_over",…}}` with `Retry-After: 2`: a code of
   its own, because the client knows nothing was done. Other `503`s stay
   `unavailable`, since a failed log write can leave the outcome unknown.
   Only `/api/*` is refused: the web app's pages and assets are still served,
   so a visitor sees the app's own "reconnecting" state rather than a JSON
   error. Health answers `503 {"status":"stopping","reason":"handing the
command log to a new instance"}`. It logs `handover_started` and stops the
   market clock.
2. **finishes what is queued.** Inside the single-writer queue, after every
   command already in it has been applied and logged.
3. **logs the pending ticks and stores a final snapshot**, so the new instance
   replays almost nothing.
4. **ends every event stream.** The web app already treats a closed stream
   as "reconnecting" and retries, and reaches the new instance once Render
   routes to it.
5. **releases the lock** and sends `NOTIFY marketlab_handover, 'released'`.
   It then watches `pg_locks` every 50 ms, without contending for the lock,
   until another session holds it. It logs `handover_completed` with the last
   entry and its state hash, closes the connection, and enters the existing
   superseded state. There it refuses everything, writes nothing, and waits
   for `SIGTERM`, then exits with code 0 (`finalFlush: "handed-over"`).

Exiting at once instead would make the platform restart it, and the restarted
process would contend for the log again.

A signal to the new instance while it waits or replays closes its server and
exits at once, without writing. PostgreSQL releases the lock when it notices
the connection has gone.

### Notification, not a polled row

A request row in a table both instances can see would also work. `NOTIFY` is
the better fit here:

- **A request cannot outlive its sender.** A row stays after the waiting
  instance gives up, crashes or is cancelled, so the holder would need to
  check that the requester is still alive or expire the row. A notification
  exists only while it is delivered, and the waiter repeats it every 2
  seconds anyway.
- **The waiter still writes nothing before it holds the lock.** A row would
  be the first write by a process that does not own the log. A notification
  touches no table, so "nothing before the lock" stays true.
- **No polling on the holder.** A row needs the active instance to query for
  it, every second or two, for as long as it runs. A notification arrives on
  the connection it already holds, at no cost until a deploy.
- **It is per database, like the lock**, so two databases on one server
  cannot interfere.

What it needs is a session that can `LISTEN`. That means a direct connection,
which DEPLOYMENT.md already requires for the session-level lock: a
transaction-mode pooler keeps neither. In production the server refuses to
start, with a message saying so, if the host contains `-pooler` or `LISTEN`
fails, rather than run an instance that could never hand over.

## Why the handover is safe

- **One writer.** The old instance writes only while it holds the lock, and
  its last write happens before it releases the lock, inside its write queue.
  While the lock is released, any use of its log fails with `LockHeldError`
  instead of reconnecting, so a stray read cannot retake the lock behind the
  new instance's back. The new instance writes only once it holds the lock.
  The gap-free `(session_id, seq)` primary key would refuse an interleaved
  write even so.
- **No log entry lost or duplicated.** Commands that reached the queue before
  the request finish on the old instance and are logged once. Commands after
  it are refused before the queue, never applied, and never logged. The new
  instance continues from the old one's last sequence number.
- **The same state.** The new instance's state hash after replay equals the
  old instance's final hash, which `handover_completed` logs and the final
  snapshot stores.
- **A command during the handover** either completes on the old instance
  (`201`, in the log, in the new instance's state) or gets `503`
  `handing_over` with `Retry-After`. It never vanishes. The web app's hero
  and order ticket wait for `Retry-After` and send the order once more with
  the same `clientOrderId` (ADR 0004). If that is refused too, they show the
  server's message: nothing was placed. Any other 5xx, or a retry whose own
  outcome is unknown, is still reported as "may have been placed".

## What can still go wrong

- **Nobody takes the lock.** The new instance died after asking, or the
  request did not come from one at all. After 10 seconds
  (`HANDOVER_WAIT_MS`) the old instance takes the lock back. It resumes only
  if the session's head is unchanged, the same check as waking from idle
  (ADR 0007), and logs `handover_abandoned` as a warning. Trading paused for
  those 10 seconds.
- **The new instance takes the lock, then dies before it serves.** The old
  instance has already stood down. It now checks every 10 seconds
  (`SUCCESSOR_CHECK_MS`) whether any session holds the writer lock. Each check
  is a short-lived connection that reads `pg_locks` and never takes the lock.
  Free on two checks in a row, it logs `successor_lost` and exits with code 1.
  The platform restarts it, and the restart takes the free lock and replays.
  Measured with 500 ms checks: exit 0.8 s after the successor was killed. On
  Render that is about 20 seconds of `503`, plus the restart. It does not take
  the lock back itself: a dead successor and a live one that has gone idle
  both leave the lock free. A successor goes idle only after five minutes
  without a stream or an order, and the old instance stops at the switch
  (observed in production), so an idle successor should not meet a
  superseded instance that is still running. If it does, the restarted
  instance takes the free lock and the successor stands down when it wakes:
  one writer still, but on the older build until the next deploy.
- **A superseded instance kept a lock it had retaken.** Waking from idle,
  an instance reconnects and takes the lock before checking the log's head.
  If another instance had written meanwhile, it stood down but kept the lock,
  so the other could never write again and the next deploy waited out
  `LOCK_WAIT_MS`. It now releases the lock before standing down (found while
  adding the check above; covered in `deploy.test.ts`).
- **The extra instance after a failed deploy** (seen four times, see
  "Production record, 2026-11-29") is not understood yet. If it is a copy of
  the live build, it asks for the lock and the live instance hands over to
  it. If it runs the failed build and that build has handover code, the
  same happens. Either way the live instance stands down. If Render then
  routes no traffic to the new holder, because the deploy has already failed,
  the site answers `503` while that instance holds the lock. The successor
  check does not help, since the lock is held. The hostnames will tell which
  it is. Each deploy's instances share a hostname segment
  (`srv-…-hibernate-<hash>-<id>`) that changes on every deploy, even of the
  same commit. Now `lock_waiting` and `application_name` also name the
  commit. No experiment is run on production to settle it: the instance name
  in `lock_waiting` and `engine_ready` will answer it at the next real failed
  deploy. Until then no guard is added, because the right guard depends on
  the answer.
- **An old instance from before handovers.** It never hears the request, so
  the new instance waits until `LOCK_WAIT_MS` as before. Production was moved
  off such an instance with a second service (see "Production record,
  2026-11-29", and DEPLOYMENT.md, "Moving off a build without handovers").
- **A request while the old instance is idle** changes nothing. Its log is
  suspended and the lock is free, so the new instance takes it on its first
  attempt. The old one finds the takeover when it next wakes and stands down,
  as before.
- **`SIGTERM` during a handover.** Shutdown waits for the handover in the
  write queue, then skips its final flush (`handed-over`), well within the
  20-second shutdown deadline.
- **Two instances at once** (a second one started by mistake). The later one
  asks and the first hands over, so the newest ends up the only writer. Run
  one instance.

## The cost, stated plainly

**A deploy now pauses trading briefly instead of waiting for the site to go
quiet.**

- **The 503 window** runs from the old instance refusing work until the new
  one is ready, and then until Render routes traffic to it. The first part is
  measured below: 0.7–1.4 seconds in the first measurement, 0.16 seconds in
  the second, on the same kind of setup. Most of the first was the new
  instance building its HTTP app after the replay. The handover itself takes
  20–200 ms. The second part is Render's health-check interval and switch.
  In the first production handover the whole window was about 6 seconds:
  2.8 s until the new instance was ready, then about 3 s until Render
  switched (see "Production record, 2026-11-29"). Until the switch, API
  requests that still reach the old instance get `503` `handing_over` in
  milliseconds, while pages load as usual. The web app shows "reconnecting"
  for streams, and retries an order once.
- **Bot ticks** are no longer lost on a deploy: the old instance logs them
  before letting go.
- **The waiting instance keeps one database connection open** until it holds
  the lock, a few seconds now.

## Measured

Local PostgreSQL 16 (Docker), two built servers (`node dist/server.js`,
production settings).

| Case                                                                              | Result                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before the amendment: the old instance has a stream open                          | the new instance never gets the lock; exits 1 at `LOCK_WAIT_MS` (reproduced in-process, and in production after 14 m 50 s)                                                                                                                                                                     |
| Handover with a stream open and a visitor trading, production timings, three runs | A released the log 49–201 ms after the request; B restored A's final snapshot in 22–55 ms (0 entries, same hash). A refused work for **658–1,423 ms** until B was ready, most of it B building its HTTP app (552–1,095 ms). The visitor got 2–7 orders answered 503, all with `Retry-After: 2` |
| The same after the hardening (2026-11-29), production timings, three runs         | A handed over in 17–19 ms; B waited 18–20 ms for the lock and replayed 0 entries. A refused work for **163–165 ms** until B was ready. During that time A served `GET /` as `200 text/html`, and orders got `503` `handing_over` with `Retry-After: 2` (one queued order completed with `201`) |
| The same in `apps/api/src/deploy.test.ts` (100 ms ticks)                          | the new instance waited 21 ms for the lock; old instance handed over in 21 ms; refused work 284 ms until the new one was ready; 3 orders got 503                                                                                                                                               |
| In-process, B polling every 2 s (`apps/api/src/handover.test.ts`)                 | B ready 324 ms after asking, A refused work for 267 ms: woken by `released`, not by its next attempt                                                                                                                                                                                           |
| The holder never answers (an instance from before handovers), `LOCK_WAIT_MS=3000` | the new instance exits 1 after 3,396 ms (including process start); the holder keeps the lock                                                                                                                                                                                                   |
| A request reaching the old instance after the takeover                            | `503` in 20–40 ms; `SIGTERM` exits 0 and writes nothing                                                                                                                                                                                                                                        |
| `SIGTERM` while still waiting for the lock                                        | exit 0 at once                                                                                                                                                                                                                                                                                 |

The tests also check each invariant directly. The log's sequence numbers are
gap-free across the handover. Every order answered with anything but `503` is
in the log exactly once. The new instance's replay hash equals the old one's
final hash. The old instance refuses orders, guests, replays and streams
afterwards. An order queued before the request completes on the old instance,
and one sent during the handover is refused and appears nowhere.

## Production record, 2026-11-29

From Render's logs and events. Times are IST.

- **Every deploy of #30–#34 failed** after `LOCK_WAIT_MS` (840 s). The live
  instance, `7e0a08c` from #29, predates handovers and released the lock only
  when idle.
- **An open page kept it busy.** Its event stream reconnected 2–12 s after
  each restart (`/api/stream` at 17:57, 18:31 and 18:47), and one page stayed
  connected from 19:01 onwards. The instance did release the lock while
  nobody was connected (`log_suspended` at 16:44, 17:45 and 18:30).
- **`pg_terminate_backend` on its connection did not help.** The process
  exited, Render restarted it in the same instance within 13 s, and it took
  the lock again (`lock_acquired`, `waitedMs: 4`).
- **Suspend then resume did not help.** Resume restarts the last successful
  deploy (`7e0a08c`), and the open page reconnected 12 s later.
- **After each failed deploy** (seen four times), another instance started
  about 10 s later and waited for the lock for about 15 minutes. Whether it
  ran the failed build or a fresh copy of the live build is not known.
- **What worked:** a second service, `marketlab-app`, built `503fa4d` and
  waited for the lock. Suspending the old service released the lock through
  its normal shutdown. The new service took it 1.3 s later and replayed 0
  entries from the old instance's final snapshot (seq 870, state hash
  matched). The old service was then deleted.
- **The health check path must be set by hand.** A service created in the
  dashboard has none, and without it Render marks the new service live while
  it is still waiting for the lock (it answers `503` "starting").
  `marketlab-app` uses `/api/health`.

The first deploy from `main` after `503fa4d` (`fa0a4bc`, #35, at 20:51) did
not hand over. The free plan had put the service to sleep: the last
instance's last line was at 20:30, after `log_suspended` at 20:16. The new
instance found the lock free (`lock_acquired`, `waitedMs: 27`) and replayed 0
entries from seq 892.

**The first handover** came with the deploy of #36, with a page open:

| Time (IST)   | Instance | Event                                                                  |
| ------------ | -------- | ---------------------------------------------------------------------- |
| 23:34:42.745 | old      | `handover_started`                                                     |
| 23:34:42.792 | new      | `lock_acquired`, waited 47 ms                                          |
| 23:34:42.839 | old      | `handover_completed`, 94 ms after starting (seq 919, hash `640d19c1…`) |
| 23:34:43.140 | new      | `replay_verified`: 0 entries, same hash                                |
| 23:34:45.536 | new      | `engine_ready`                                                         |
| about 48.6   | Render   | traffic switched to the new instance                                   |
| 23:34:51.0   | browser  | the open tab's stream reconnected, with no error page                  |

- **API requests were refused for about 6 seconds**, from `handover_started`
  to the switch. Pages stayed up throughout.
- **The old instance stops at the switch.** Its last log line came within a
  second of it, not 60 seconds later.
- **`RENDER_INSTANCE_ID` and `RENDER_GIT_COMMIT` are set**, so
  `application_name` carries the instance and the commit.
- **The holder's name in `lock_waiting` was empty** only because the old
  instance's build predates connection naming. From this build on, it names
  the holder.

Platform behaviour 1 (the new instance starts while the old one serves) and 2
(traffic switches only to a healthy instance; a failed deploy leaves the old
one serving) are observed. Behaviour 3 is observed to be different: the old
instance stops at the switch. Render's own 15-minute limit is still assumed:
the failed deploys ended at our `LOCK_WAIT_MS`, before it.

## Alternatives considered

- **Fail at startup (before this ADR).** Simple and safe, but every deploy
  made during use fails, and an idle old instance crashed on its next request.
- **Wait until the old instance is idle (this ADR's first decision).** Safe,
  and it needs no cooperation from the old instance. But one open tab blocks
  it, which made every production deploy fail. It remains the behaviour
  towards an old instance that cannot answer, with `LOCK_WAIT_MS` as the
  backstop.
- **Block in `pg_advisory_lock`.** The same wait without polling, but the
  database holds the waiting backend with no timeout of our choosing, and
  there is no progress to log or point at which to ask for a handover.
- **Let the new instance take the lock away** (`pg_terminate_backend` on the
  old instance's connection). The old instance would treat its lost
  connection as fatal and restart. Its last writes would race the new
  instance's replay. And anything able to terminate other backends can also
  break the single-writer guarantee.
- **A polled request row.** Workable; see "Notification, not a polled row"
  for why it was not chosen.
- **Close the hero's stream when the tab is hidden.** It would shorten the
  wait in some cases, but a visible tab, or the terminal in use, would still
  block a deploy indefinitely.
