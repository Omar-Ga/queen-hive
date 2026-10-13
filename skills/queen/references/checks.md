# Machine checks

Checks are run by the service, not by a model. Use them for facts that should
never depend on a worker's judgement: the tests pass, a file exists, nothing
outside a folder changed.

## Two places, two effects

| Where | How | When it runs | On failure |
|---|---|---|---|
| On the loop | `queenctl workflow loop <workflow> --checks <file>` | Each time the evaluator accepts | The failure becomes repair feedback and the loop repeats |
| On a submission | `queenctl submit <order> --checks <file>` | Once, after the chain finishes | The job fails. Nothing is repaired |

Loop checks are saved in the workflow, so they suit a workflow dedicated to one
project. Submission checks belong to one job, so they suit a general workflow
used across projects, as a final gate. For a general workflow, also name the
commands in the work order's Verification section: that is how the Coder and
Reviewer learn to run them during the loop.

## The file

A JSON array of at most 20 checks, each `{ "id", "type", "config" }`:

```json
[
  { "id": "tests", "type": "verification_command", "config": { "argv": ["npm", "test"], "timeout_ms": 120000 } },
  { "id": "files", "type": "expected_files", "config": { "paths": ["src/csv.js", "test/csv.test.js"] } },
  { "id": "scope", "type": "allowed_changed_paths", "config": { "paths": ["src", "test"] } }
]
```

| Type | Config | Passes when |
|---|---|---|
| `verification_command` | `argv` (command and arguments, no shell), optional `cwd` (relative), `timeout_ms` (1,000–300,000; default 60,000) | The command exits 0 |
| `expected_files` | `paths` (relative) | Every path exists |
| `forbidden_files` | `paths` (relative) | No path exists |
| `allowed_changed_paths` | `paths` (relative; may be empty) | Every file changed since submission is under one of the paths. Needs a git repository |
| `git_diff_clean` | optional `allow_untracked` | The working tree is unchanged since submission. Needs a git repository |
| `required_text` | `text`, optional `case_sensitive` | The text appears in a worker's result or handoff |
| `forbidden_text` | `text`, optional `case_sensitive` | The text appears in no worker's result or handoff |

Notes:

- `argv` is not a shell line. Write `["npm", "run", "lint"]`, not `"npm run lint"`,
  and no pipes or `&&`. Put compound steps in a project script and call that.
- Paths are relative to the target directory and may not leave it.
- A check that cannot be evaluated (for example a git check outside a
  repository) reports `unknown`. An unknown loop check stops the job instead of
  guessing.
- The text checks look at worker reports, not at files in the project.

Inspect results with `queenctl acceptance <job-id>`.
