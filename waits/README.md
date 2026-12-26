# waits

Approval waits and leased chat delivery backed by SQLite. `core.open` calls `init(s)` after `reports.init(s)`.

## Approvals

`approval(s, jobId, digest, summary, until, options = {})` creates an approval wait and returns `{key, until}`. `key` is a random UUID and `until` is integer epoch milliseconds. `until` accepts an ISO time or milliseconds and must be in the future. It adds the persistent warning `approval:<key>` through `reports.notice` with text `approval waiting: <summary>` and action `answer the approval on your phone`.

Without options, the wait uses `s.config.approval_server` and `s.config.approval_tool`. If either setting is missing, creation throws code `78`. On every poll `waits.poll` calls that tool with `{id: key, digest, summary, expires_at: ISO}` and expects `{decision: "approved" | "denied" | "pending", digest}`. A response whose `digest` is missing or differs from the bound digest is ignored and recorded as an error; only a matching digest may approve or deny. The key is never exposed to chat as an answer channel. There is no manual approve function.

Complete legacy options `{server, create_tool, get_tool, request}` enable the old two-tool protocol: `create_tool` receives `request`, and `get_tool` receives `{id: ask_id}`. Partial legacy options are rejected with code `78`. Callers must allow legacy options only for config-owned jobs; standalone and agent-owned approval steps use the configured single tool. Legacy ask ids and returned ask ids must match; an optional returned `digest` must match the binding. Accepted legacy statuses are `yes`/`approved`/`accepted`, `no`/`denied`/`declined`/`rejected`/`cancelled`/`canceled`, and `expired`. `poll_ms` (default 120000) and `timeout_ms` (default 60000) are positive millisecond overrides usable with either protocol.

`status(s, key)` returns `{state, output, until}` and does not poll a server. Approval states are `waiting`, `approved`, `denied`, and `expired`; an unknown key throws code `2`. Waiting, denied, and expired waits have `output: null`. Approved legacy output is `{status: "approved", ask_id, digest, ask}`. Approved single-tool output is `{status: "approved", decision: "approved", digest, response}`.

`cancel(s, jobId)` expires every waiting or claimed wait for that job, clears its approval warning, and returns the closed keys without approving anything.

`poll(s)` returns promptly. It expires due waits, clears their warnings, reclaims expired message leases, and starts each due approval poll independently in the background. A slow or unreachable approval server cannot hold up other approvals, expiry, chat delivery, or the serving tick. Transport errors stay in `last_error` and the wait remains `waiting` until a response or expiry.

## Chat messages

`send(s, chat, text, until, jobId = null)` queues a message and returns `{key, until}`.

`claim(s, chat)` atomically leases the oldest available message for that chat and returns `{id, key, chat, text, lease, until, attempts, lease_until, job_id}`. It throws code `75` when nothing is available. A lease lasts 60 seconds or until the message expires, whichever is first. A claimed message whose lease expires before `done` is delivered again with a new lease and token. Active leases and completed messages are never returned again.

`done(s, id, lease, result)` completes a claimed message only with its current, unexpired lease. It returns `{id, key, chat, text, state: "done", result, until, completed_at}`. Unknown ids throw `78`; wrong, expired, or reused leases and already completed messages throw `75`. A chat client calls `done` only after delivery succeeds; on send failure it stops without calling `done` so the lease can expire.

Approval operations and chat operations use separate records and keys. `claim` and `done` never change approval state, and an approval key passed to `done` is an unknown message.

Messages have no approval warning. `status` on a message key returns `waiting`, `approved`, or `expired`; `approved` means the message was delivered and completed, with the stored result as output.
