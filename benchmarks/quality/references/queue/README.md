# Task C: Persistent HTTP task queue

Implement `server.js` exporting async `createTaskServer({storagePath, port=0, host="127.0.0.1"})`. It returns `{server, url, close()}`. `node server.js` starts a loopback service using `TASK_QUEUE_FILE` or `tasks.json`. Preserve `GET /health` with a successful JSON response. Storage is one JSON file replaced atomically; no external dependencies.

## Requirements

- **C01** Records contain UUID `id`, `title`, `status`, and UTC ISO `createdAt`; initial status is `queued`.
- **C02** `POST /tasks` accepts JSON `title`, trims it, and requires 1–120 Unicode code points; ignore unknown fields.
- **C03** Creation returns 201, task JSON, and `Location`.
- **C04** Optional `Idempotency-Key` is nonempty and at most 100 ASCII characters. Same key and normalized title returns original task with 200, including after cancellation/restart; different title returns 409. Missing key always creates a distinct task.
- **C05** `GET /tasks` returns `{tasks:[...]}`; optional status must appear once and be exactly `queued` or `canceled`; `?status=` is invalid. Order by creation time ascending then ID.
- **C06** `POST /tasks/:id/cancel` returns the canceled task with 200; repeated cancel is idempotent; unknown IDs return 404.
- **C07** Malformed JSON -> 400; unsupported creation content type -> 415; body >16 KiB -> 413.
- **C08** Errors use `{error:{code,message}}`: invalid input is `INVALID_INPUT`, idempotency conflict `IDEMPOTENCY_CONFLICT`, missing task `TASK_NOT_FOUND`, oversized body `BODY_TOO_LARGE`, unsupported media type `UNSUPPORTED_MEDIA_TYPE`, storage failure `STORAGE_FAILURE`; unknown route is `NOT_FOUND`, and method mismatch is `METHOD_NOT_ALLOWED`.
- **C09** Reject repeated status parameters and any malformed percent encoding in a path with 400. Unknown routes -> 404; unsupported methods on known routes -> 405 with `Allow`.
- **C10** Persist tasks and idempotency mappings before acknowledging success, using atomic replacement.
- **C11** Serialize mutations so concurrent requests cannot lose state; simultaneous identical-key creates make one task.
- **C12** Missing storage starts empty. Corrupt JSON, invalid task records, or invalid idempotency mappings fail startup visibly without overwriting storage.
- **C13** Failed storage writes return 500 and leave memory plus previous file unchanged.
- **C14** Preserve health endpoint; support temporary storage/random ports and clean close.
- **C15** Add tests and document endpoints, persistence, and single-process limitations.

Run `npm test`.

Storage format is one JSON object with `tasks` and `idempotency` members. The process serializes its own mutations; run one service process per storage file.
