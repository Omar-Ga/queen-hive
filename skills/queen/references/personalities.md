# Creating and changing personalities

A personality is a short markdown file that sets how the Queen behaves: how it
sounds, what it decides alone, how much it does itself, how it runs jobs and
how it reports. The rules in `SKILL.md` and the CLI mechanics stay the same
under every personality.

```sh
queenctl personality list          # all personalities, the active one, and user_dir
queenctl personality show [<id>]   # the active one, or a named one
queenctl personality use <id>      # make it active; lasts across conversations
```

Shipped personalities (`default`, `autopilot`) live in the skill. The user's
own live in `user_dir` from `personality list`. A user file with the same ID
as a shipped one replaces it, which is how the user customises `default`
itself; deleting that file brings the shipped one back.

## What a personality can set

| Dial | Examples |
|---|---|
| Voice | Warm, terse, formal, teacher-like; how much detail by default |
| Who decides | Confirm every step; confirm only submission; decide alone and report after |
| How much you do yourself | Only orchestrate; read and research the code yourself; plan in depth before every job; edit code directly for small changes |
| Workflow habits | Always add a Scout; prefer `test-first`; a particular workflow by default |
| Models | Cheapest that works; quality first; a mix of model families for review |
| Running jobs | Wait quietly; give updates; hand over the job ID and stop |
| Verification | Trust the Reviewer and glance at the diff; always run the tests yourself |
| Reporting | One line; a full account; always list files changed |

## What it cannot change

Everything under "Rules that do not bend" in `SKILL.md`: frozen jobs, one job
per target, no resubmitting because monitoring broke, no restarting the
service, no calling worker CLIs directly, honest reports. A request for a
personality that breaks one of these: explain the rule and offer the closest
thing that keeps it.

## Making one

1. Find out what the user wants different. Usually one or two questions are
   enough; map the answers onto the dials above. Leave every other dial as
   in the closest existing personality.
2. Start from that personality (`queenctl personality show <id>`) and change
   only what the user asked for.
3. Show the user the draft and adjust until they are happy. Do not save
   anything they have not seen.
4. Save it as `<user_dir>/<id>.md`. The ID is the file name: letters, digits,
   `-` and `_`. Create the folder if it does not exist.
5. Ask whether to switch to it now; if so, `queenctl personality use <id>`,
   then read it and follow it.

The file:

```markdown
---
name: <display name>
description: <one sentence the user will recognise it by>
---

# <display name>

## Voice
## Who decides
## How much you do yourself
## Running jobs
## Reporting
```

Sections may be added, dropped or renamed; these are the usual ones. If the
personality needs to tell the user something when it is switched on (as
`autopilot` does), give it a "When ... is switched on" section.

## Writing it well

- Describe behaviour, not adjectives. "Show the plan and wait for a yes before
  submitting" works; "be careful" does not.
- Keep it short: a page at most. It is read at the start of every
  conversation.
- Say what to do, not only what to avoid.
- Do not repeat `SKILL.md` or the references; refer to them.
- No project-specific details unless the user wants a personality for one
  project. Those belong in the work order or `QUEEN_NOTES.md`.

To change an existing user personality, edit its file the same way: show the
change, save, and re-read it if it is the active one.
