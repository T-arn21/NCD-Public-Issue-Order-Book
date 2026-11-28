# Order-book design and verification

## Atomic allocation and ordering

PostgreSQL decides each application in a single function call and commit. The write order is idempotency receipt, shared issue-lifecycle lock, PAN row, issue row, category row, and series rows sorted by code. A request checks all category units, each series cap, and the PAN's proposed exposure before writing any allocation. Database constraints bound counters, and the accepted application, its lines, the counters, and the receipt commit together. The issue row remains locked through commit, so its sequence number records commit order. First-come-first-served is based on commit order.

Retail exposure sums accepted positions in open issues. The smallest configured cap of the target issue and open issues holding the PAN's Retail units applies. The keyed PAN digest identifies the same investor across client codes. The issue-lifecycle lock makes the set of open issues stable for the decision. Configured non-Retail caps are issue-scoped.

## Retries, withdrawals, and closure

A unique client-and-key receipt reserves a decision. The fingerprint includes issue ID and validated lines in submitted order. A concurrent retry waits for the original transaction. Identical accepted replays return the original body with HTTP 200. A cached decline returns its original HTTP 409, and a different fingerprint gives HTTP 409 `idempotency_conflict`. Receipts live as long as the application data. An investor uses a fresh key for another decision after capacity changes.

Withdrawal locks the PAN and issue, then changes the application's status only while it is accepted. Exactly one transaction restores the category and series units and reduces the PAN position. Close takes the exclusive lifecycle lock and then the issue row. It waits for earlier writers, makes closed issues stop contributing to pooled exposure, and makes later new applications and withdrawals decline.

## Throughput and observed results

The issue-row lock, transaction write cost, synchronous commit, and HTTP/DB queues bound hot-issue throughput. The one-call transaction minimizes lock hold time across the API-to-DB boundary. Separate pools keep readiness and close responsive during the apply queue. The next optimization would be to measure lock wait and WAL flush time independently. Issuing positive allocations through one sequencer remains necessary to preserve commit order. A future design could reduce contention from clearly exhausted requests once it can prove a consistent decline across withdrawals and closure.

A localhost HTTP run against PostgreSQL 18 seeded 25,000 clients and reached 20,000 requests in flight. It recorded 750 acceptances, 2,000 replays, 5,311 new `issue_closed` declines, no 5xx or transport errors, and 57 reconciled state snapshots. Retail used all 20,000 units. Client-observed p50 was 3,778 ms and p99 was 6,327 ms. During a real local database restart, readiness returned 503, liveness stayed at 200, and the original balances were intact after recovery.

After an Oracle VM reboot, public HTTPS liveness, readiness, metrics, and the original smoke-test balances recovered. A subsequent public HTTPS run seeded 1,000 synthetic clients and reached 2,000 requests in flight. It recorded 250 acceptances, 200 replays, 452 new `issue_closed` declines, zero server or transport errors, and 60 reconciled state snapshots. Retail used all 6,660 units. Client-observed p50 was 6,064 ms and p99 was 9,854 ms. The full public run disconnected during client seeding, before applications were sent. [Public benchmark issue](https://130.210.36.55/issues/4cd488a3-2129-47a4-8b29-aa41a42d158f)

During a controlled PostgreSQL stop on the Oracle VM, HTTPS liveness returned 200 and readiness returned 503. Public readiness returned 200 after PostgreSQL started again.

## Exchange delivery and availability

An exchange integration would write an outbox event in the allocation transaction, then have a worker publish it using the application ID as the exchange idempotency key. Transient failures would leave the accepted application and its reservation intact while the worker retries. An exchange reference and reconciliation job would resolve ambiguous acknowledgements. An ordered withdrawal event would cancel a pending delivery or request reversal if delivery was already acknowledged. End-to-end exactly-once effects require an exchange deduplication or reconciliation contract.

During a database outage, readiness fails and writes cannot invent a decision. After a lost response, the same client and key recover the durable result when the database is back. A production failover design would require one writable primary and a durability policy that preserves acknowledged commits. This single-VM exercise prioritizes allocation consistency and has a single point of failure.

## On-call signals and AI usage

At issue opening, page for readiness loss, sustained 5xx, or any mismatch between accepted lines and balances. Track p99, write-pool backlog, and database lock waits to locate slowdowns. Category exhaustion is a normal business outcome. Outcome counters survive API restart. The latency histogram is per process.

The project owner chose the stack, all-or-nothing allocation, cross-issue Retail pooling, strictest-limit selection, durable decline replay, Oracle-only free hosting, and a small commit series. Codex drafted and implemented the service, tests, deployment files, and documentation, and ran the local verification.
