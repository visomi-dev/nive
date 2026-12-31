# Assistant job replies

With `ASSISTANT_JOBS=on`, the job owner can read review metadata at
`GET /assistant/jobs/:id` and post a reply to `/assistant/jobs/:id/reply`. The
routes use the full account session, the standard mutation origin and CSRF
checks, and assistant request limits. Another account's job returns the same
response as a missing job. With the feature off, both routes return a 404.

A reply sends the displayed round, a random operation UUID and one action
(`confirm`, `discard`, or `request_change`). The first proposal is round zero.
A row lock serializes replies. A new reply requires the current round.
Replaying the same action, round and operation succeeds without applying it
again. A ready job accepts all three actions. During a change round in
`queued` or `waiting_app`, confirm accepts the previous proposal and discard
closes the job. A running change refuses new replies. A pending wake-up for a
confirmed or discarded job cannot claim a lease or reserve balance.
The phone can edit individual proposal rows through `@nive/finance` and
handles saving to the vault after confirmation. The job accepts up to five
change rounds and expires at the earlier of its existing expiry and seven
days from the first result. Each round uses the original document selection.
Additional documents require a new job.

A change advances the round and queues the same job through normal lease and
balance admission. Each new round gets four attempts to recover from transient
failures. Active time, model calls and cost accrue across the entire job.
[Assistant jobs](../architecture.md#assistant-jobs) describes the reservations,
settlement and spending caps.

The reply route carries control metadata only. The worker uses a server-bound
job and round, the operation UUID and the last published result UUID to open
the request and previous proposal through an injected port. The port must
resolve the same input for a round when a lease is retried. With no content
available, the handler returns `waiting_app`. The standalone fake worker has
no change-content adapter. Transport and custody of that content require an
owner decision. Existing ready rows without a published result reference can
still be confirmed or discarded.

An attempt creates a fresh model conversation. The validated previous
proposal, request of up to 500 Unicode characters, and document values arrive
in untrusted envelopes. The model has read-only document tools scoped to the
job. Result publication takes its job from the lease. The sink stages the
validated proposal under the job and lease IDs. The ready transition publishes
the reference, so a crashed or stale attempt's staged result stays unpublished.
A change that exhausts its retries, hits a limit or otherwise fails returns
the job to `ready` with the last published proposal and its original expiry.
The round still counts toward the five-round limit, and charges and usage
remain on the job. The review response exposes the controlled failure code.
An off-topic response follows the same path with
`assistant_change_off_topic`. A failure before the first result ends the job
in `failed`. Once the job expires, the previous proposal is closed for review.
PostgreSQL and Redis carry control metadata, and the worker passes no readable
requests, proposal values or document data into errors or telemetry.
