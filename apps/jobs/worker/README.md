# Jobs worker

The worker owns PostgreSQL, Redis, lease renewals, time and model limits,
balance accounting, and telemetry. In assistant mode, it starts one fresh Linux
process per claimed lease to run the scripted agent. Assistant jobs remain opt-in
in development and test. The worker build emits `assistant-child.js` beside
`main.js`, and the runtime image copies the whole build directory.

## Payment reminders

Supply the same Web Push key pair as the gateway or standalone API, along with
the worker's PostgreSQL connection. The worker checks the database connection
before starting delivery. Without keys it runs any configured assistant or
document jobs and exits cleanly if it has no work.

## Assistant process

The child has an empty environment and one private IPC socket. Its standard
streams go to the null device. The launcher uses fixed Node flags, disables the
inspector and sets Node's file permissions to read access for the worker build
directory. Node's permission model here does not block network access from the
child. Linux `setpriv` configures a parent-death signal so a child exits
when its parent dies, even during a blocked handler. The child also checks its
parent PID before it starts accepting work.

IPC frames carry up to 1 KiB of JSON. The parent validates each operation in
order and binds it to its own lease. It accepts a final outcome after the child
closes its sending side and the parent has killed and reaped it. Time limits
and lease loss also kill and reap the child. On SIGTERM the worker stops
claiming jobs and gives active runs up to 12 seconds to finish. It then aborts
and reaps any remaining children, reserving three seconds for cleanup within
the 15-second shutdown deadline. Telemetry has one additional second. Child
crashes, out-of-memory exits and protocol failures use the existing `handler_failed`
outcome. An interrupted lease retains the existing recovery and retry rules.

The V8 limit is 32 MiB for old space and 4 MiB per young-generation semispace.
On viserver, 20 scripted runs of the built child completed at each old-space
limit tested, 16 and 32 MiB. The 32 MiB limit leaves more room for allocations
and raised median peak RSS by 1.3 MiB.
The process's resident memory also includes the Node runtime, native allocations
and code. The boundary is for the shipped scripted agent and relies on Node's
permissions for its filesystem checks.

## Assistant isolation test

CI runs the small scenario on every pull request with two invented people and
three jobs per person. It runs real child processes with a scripted model and
disposable PostgreSQL, Redis and private S3 services. The audit checks parent
output and telemetry, PostgreSQL, Redis and proposal handoff. It also exercises
the output scanner by deliberately forwarding a synthetic marker from a child.

```sh
pnpm nx run jobs-worker:assistant-isolation
```

The test uses an isolated Compose project with loopback ports and removes its
services, volumes and captured telemetry on teardown.

The planned pre-release check uses 50 invented people and 2,000 jobs. Run it
before a release once the owner gives the go-ahead.

```sh
ASSISTANT_ISOLATION_SIZE=large pnpm nx run jobs-worker:assistant-isolation
```
