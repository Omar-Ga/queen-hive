# Queen-Worker MVP Orchestration Contract

Contract version: `1`

This document specifies the boundary between an interactive queen, the local orchestration app, and headless `agy` workers. The discovery-only vertical slice implements the service, a lightweight browser GUI, CLI, durable jobs, one checked-in active workflow, and the `agy` discovery adapter. The implementation workflow and workflow editor remain deferred.

## Development usage

The current service is started manually with `npm run service`. It prints a one-time loopback GUI URL for the Git project from which it was launched. During development, run `npm run queenctl -- submit <work-order.md>` or `npm run queenctl -- wait <job-id>`. The active workflow is the target repository's `.queenctl/workflow.json`; contract version 1 accepts exactly one active workflow containing one `agy` discovery node.

Runtime state, job records, authentication token, and artifacts are stored outside the project under `$QUEENCTL_STATE_DIR` or the platform state directory. The service listens only on loopback and `queenctl` authenticates with the private token created in that state directory.

The browser GUI exchanges its one-time startup URL for an HttpOnly, same-site session cookie; it does not receive the CLI bearer token. State-changing browser requests must originate from the service's own loopback origin. The GUI displays service health and the checked-in active workflow, creates a work order from the four required sections, submits it through the same durable job runner, and polls the persisted job for its concise result. Raw logs remain artifact references rather than browser content.

## Responsibilities

### Queen

The queen is the interactive subscription app and model selected by the user. It turns the user's request into a work-order file, submits that file through `queenctl`, and evaluates the concise result. It neither chooses the GUI workflow nor launches `agy`.

### App

The app resolves the current project, loads its single active GUI workflow, persists a job, executes workflow nodes, prepares worker contexts, enforces permissions and concurrency, and normalizes results. It owns raw logs and transcripts.

### Worker

A worker is a fresh headless `agy` conversation for one workflow node. The app explicitly loads one profile from `worker-profiles/` and supplies the node's bounded task and relevant artifacts.

## Queen CLI

Run commands from within the target Git repository. `queenctl` resolves the project as the nearest containing Git root.

### Submit

```text
queenctl submit <work-order.md>
```

`submit` must:

1. Resolve the project and validate that the work-order path is a readable UTF-8 regular file.
2. Validate the required Markdown structure below.
3. Require exactly one active GUI workflow for the project.
4. Persist a new job before starting workflow execution. Every successful submission creates a new job; retries are not implicitly deduplicated.
5. Immediately write `queenctl: job <job-id> accepted` to stderr.
6. Wait while the durable job continues independently of the client connection.
7. Write exactly one result-envelope JSON object to stdout when the job reaches a terminal state.

Disconnecting or interrupting `queenctl` must not cancel the job.

### Resume a wait

```text
queenctl wait <job-id>
```

`wait` attaches to an existing job without creating or restarting one. It writes progress only to stderr and the same final JSON envelope to stdout.

### Exit codes

| Code | Meaning |
|---:|---|
| `0` | Workflow succeeded. |
| `2` | Invalid invocation, project, work order, or active-workflow configuration. |
| `3` | The local app is unreachable. |
| `4` | Workflow failed, including exact worker-model unavailability. |
| `5` | Workflow stopped because user action or approval is required. |

Diagnostic and progress output belongs on stderr. Stdout is reserved for the final JSON envelope so another agent can parse it safely.

## Browser GUI

The GUI is a human-facing control surface for the same discovery-only job path. It targets the service launch project and does not let the browser select a workflow, worker, model, or permission level. Its work-order form produces the exact Markdown structure below and is validated by the service before a job is persisted. The GUI may show queued and running states, then the terminal result envelope's summary, evidence, validation, warnings, unresolved questions, artifacts, and error.

Refreshing or disconnecting the browser does not cancel a persisted job. The GUI remembers its last submitted job ID in browser-local storage and reattaches on reload; any known job ID can also be recovered through `queenctl wait <job-id>`.

## Work-order format

The file is Markdown and must contain these level-two headings exactly once, in this order, with non-empty content beneath each heading:

```markdown
## Objective

State the bounded outcome.

## Acceptance Criteria

- State observable conditions for success.

## Constraints

- State authority, safety, compatibility, and scope limits.

## Context / Artifacts

- List relevant paths, prior decisions, and evidence. Use `None` when there are no supplied artifacts.
```

Additional level-three headings are allowed within a required section. Additional level-two headings are rejected in contract version 1 to keep parsing deterministic.

Malformed example—rejected because two required sections are absent:

```markdown
## Objective

Find the authentication entry point.

## Constraints

Read only.
```

## Job lifecycle

Terminal statuses are `succeeded`, `failed`, `needs_user_action`, and `cancelled`. The app assigns a stable job ID before execution and records the workflow version, profile bytes/hash, exact model and effort, timestamps, commands, permissions, worktree, artifacts, and terminal reason.

Each node starts a new `agy` conversation. Contract version 1 does not continue conversations between nodes or jobs.

## Worker invocation invariants

Every invocation must explicitly include:

```text
--new-project --model gemini-3.8-flash-low --effort low --sandbox --output-format json --json-schema <absolute-path-to-worker-profiles/result.schema.json>
```

Discovery nodes use `--mode plan`. Implementation nodes use `--mode accept-edits` and run with their working directory set to the job's worktree.

`--new-project` is mandatory so a node cannot inherit a stale Antigravity project association from an earlier CLI run. The JSON schema is mandatory because prose-only formatting instructions are not a reliable machine boundary. The app must not pass `--continue`, `--conversation`, or `--dangerously-skip-permissions`. If `gemini-3.8-flash-low` cannot run, the node and job fail without substitution.

When `agy` returns its JSON wrapper, the app consumes `structured_output` as the worker payload and does not parse the presentation-oriented `response` string.

The app loads the selected worker-profile file and `worker-profiles/result.schema.json` as data, records their SHA-256 hashes, and includes the profile's full contents in the assembled worker prompt. Profiles are not automatic project instructions.

## Permissions and worktrees

- Discovery has read-only repository access and cannot install dependencies or alter files.
- Implementation receives write access only inside a dedicated Git worktree created from the project's current `HEAD`.
- Uncommitted changes in the user's main working tree are not copied into the implementation worktree. The result must warn when such changes existed at job creation.
- The app permits multiple read-only nodes but holds a global per-project lock allowing only one implementation worker.
- A successful implementation remains in its worktree. Nothing commits, merges, rebases, or deletes it automatically.
- Only an explicit user action in the GUI may accept implementation changes in the MVP.
- A headless permission request that cannot be satisfied safely terminates as `needs_user_action` rather than weakening permissions.

## Result envelope

The app returns this versioned shape. Paths are absolute local paths or project-relative paths identified by their field documentation in the future implementation.

```json
{
  "schema_version": 1,
  "job_id": "01J...",
  "status": "succeeded",
  "workflow": {
    "id": "workflow-id",
    "name": "Active workflow name",
    "version": 1
  },
  "worker_runs": [
    {
      "role": "discovery",
      "model": "gemini-3.8-flash-low",
      "effort": "low",
      "profile_version": 1,
      "profile_sha256": "hex-encoded-sha256",
      "session_id": "fresh-session-id",
      "status": "succeeded"
    }
  ],
  "summary": "Concise outcome for the queen.",
  "evidence": [
    {
      "path": "src/example.ts",
      "line": 42,
      "claim": "What this evidence establishes"
    }
  ],
  "artifacts": ["absolute-or-project-relative-path"],
  "changed_files": [],
  "validation": [
    {
      "command": "test command",
      "status": "passed",
      "summary": "Concise result"
    }
  ],
  "warnings": [],
  "unresolved_questions": [],
  "worktree": null,
  "error": null
}
```

`worktree` is `null` for read-only workflows. For implementation it is an object containing the worktree path, source `HEAD`, branch name, diff artifact, and acceptance state. `error` is `null` on success and otherwise contains a stable code plus a concise message. Raw worker transcripts and unrestricted command output are never embedded; the envelope references stored artifacts instead.

## Deferred capabilities

Contract version 1 excludes queen model selection, workflow editing or queen-selected workflows, automatic routing, worker-session continuation, queen-authorized acceptance, automatic merging, desktop packaging, and automatic worker-model fallback.
