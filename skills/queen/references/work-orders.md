# Writing a work order

The work order is the one thing every worker receives unchanged, and the only
thing a Reviewer accepts against. A fast model given a complete work order
usually gets it right the first time. Given a vague one it will produce
something plausible that solves a different problem, and the Reviewer will
accept it, because nothing in the work order says otherwise.

Write it for a capable reader who has never seen the project or this
conversation.

## Shape

```markdown
# Work order: <short title>

## Objective
Two or three sentences: what is wanted and why. The why lets workers make
sensible choices where you were silent.

## Requirements
1. One checkable statement each. Name the files, functions and interfaces.
2. State exact behaviour at the boundaries: empty input, limits, ordering,
   inclusive or exclusive ranges, what happens on error and which error.
3. Say what must not change.

## Verification
- The commands that must pass, exactly as typed (for example `npm test`).

## Constraints
- Prohibitions: no new dependencies, no commits, files that are off limits.
- Conventions to follow, or the guidance file that states them.

## Context
- Pointers: the ticket, spec sections and guidance files that apply, and
  decisions already made with the user. Add paths or helpers you already
  know; do not explore the code to fill this in. The Coder reads the code.
- A follow-up to an earlier job: submit with `--from <job-id>` and say in one
  line what to take from it ("the Scout's findings.md lists the failing
  cases"), instead of pasting its results into the order.
```

## What makes the difference

- **Numbered, checkable requirements.** The Reviewer turns each into a
  checklist line and probes it. "Handle errors properly" cannot be checked;
  "a missing account throws `NotFoundError`" can.
- **The hard parts in words.** Put your effort where a reader would go wrong:
  the rule with an exception, the off-by-one, the case that looks like a
  familiar pattern but is not. Say that it differs.
- **Verification commands.** The workflow templates carry no project-specific
  checks; the Coder and Reviewer run what this section names.
- **Silence is permission.** Anything unstated is the Coder's choice and will be
  accepted if reasonable. If you care, write it down.
- **Only what was asked.** Do not add deliverables the user did not ask for
  (new documentation, extra features, new limits). Suggest them to the user
  instead; they are cheap to add in a later job. Keeping something that
  already exists accurate is part of the change, not an extra: if the README
  already documents the module, say to update that section.
- **One job, one objective.** Split unrelated changes into separate
  submissions; they queue per target directory.

## By task type

- **Feature** (`code-review`, `test-first`): requirements carry the weight.
  Include one or two worked examples with exact expected output.
- **Bug** (`bug-fix`): state what happens, what should happen, and how to
  trigger it. Do not prescribe the fix unless you have confirmed the cause.
- **Investigation** (`investigate`): ask the question precisely and say what
  you will do with the answer, so the Scout knows where to stop.
- **Audit** (`audit`): name the scope (a diff, a branch, a directory) and the
  concern (correctness, security, performance).
- **Refactor**: state the behaviour that must stay identical and how that is
  demonstrated.

## Before submitting

- Could someone do this with only the file and the repository? Remove
  references to "what we discussed".
- Does every requirement have a way to be checked?
- Do the requirements agree with each other? An allowed input the return type
  cannot represent, or two rules that collide, makes a worker stop.
- Is the file outside the target directory, and are you in the target
  directory when you run `queenctl submit`?
