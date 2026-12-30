# Assistant isolation test

CI runs the small scenario on every pull request with two invented people and
three jobs per person. Both sizes run the worker entry point in separate Node
processes with a test fake model and disposable PostgreSQL, Redis and private S3
services. They use the same test and leak checks.

Before a release, run the large scenario with 50 invented people and 2,000 jobs.

```sh
ASSISTANT_ISOLATION_SIZE=large pnpm nx run jobs-worker:assistant-isolation
```

Omit `ASSISTANT_ISOLATION_SIZE` to run the small scenario. The test uses an
isolated Compose project with loopback ports and removes its services, volumes
and captured telemetry on teardown.
