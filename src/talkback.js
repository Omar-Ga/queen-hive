// Chain + talk-back (workflow mode 'talkback'): workers run one after another in chain
// order, with the repair loop, like a chain; but each step's result is its final
// message, passed verbatim to the next worker, and any worker can `queenctl ask` /
// `tell` a teammate earlier or later in the chain while it works (the team-room
// broker in src/room.js and service.js). No handoff files and no shared workspace.
// The loop evaluator decides with `queenctl loop complete` or `queenctl loop repair`.

import { roomCommands } from './room.js';

// Longest final message passed on to the next worker; anything longer is cut.
export const STEP_MESSAGE_LIMIT = 20_000;

function rosterLines(roster, selfId) {
  return roster.map((w, i) => `${i + 1}. **${w.id}**${w.id === selfId ? ' (you)' : ''}: ${w.name}${w.summary ? ` — ${w.summary}` : ''}`).join('\n');
}

function skillsSection(worker) {
  if (!Array.isArray(worker.skills) || !worker.skills.length) return '';
  return '## Assigned skills\n\nBefore starting, read the SKILL.md file of every skill assigned to you at the paths below, then apply only the ones relevant to the task.\n\n' + worker.skills.map((skill) => {
    const s = typeof skill === 'string' ? { id: skill } : skill;
    return `- **${s.name || s.id}**: ${s.description || 'Assigned skill'}\n  Path: ${s.snapshotPath || `[snapshot skills/${s.id}/SKILL.md]`}`;
  }).join('\n');
}

// What a worker gets the first time its session starts, whether for its own step or
// because a teammate asked it something first. Turn-specific instructions come after.
export function buildTalkbackBrief({ worker, roster, workOrder, workOrderPath, jobId, loop }) {
  const parts = [worker.instructions || ''];
  const loopLine = loop ? `\n\nRepair loop: after **${loop.source}** reviews the work, it either accepts it or sends it back to **${loop.target}**, and the steps from ${loop.target} to ${loop.source} run again (at most ${loop.max_passes} passes in all).` : '';
  parts.push(`## Chain with talk-back\n\nYou are **${worker.id}** in a chain of AI agents for Queen job ${jobId || '[job ID]'}. Each agent has its own session; you all work on the same project files. Queen runs the steps in this order, one at a time:\n\n${rosterLines(roster, worker.id)}${loopLine}\n\nWhen a step ends, Queen passes that worker's final message to the next worker. While you work you can also talk to any teammate, earlier or later in the chain, through Queen:\n\n${roomCommands()}\n\nSend focused prompts and summaries, not transcripts or whole files: teammates can read the project files themselves, so point at paths and lines. When a teammate owns a decision (for example the spec or the review criteria), ask it instead of guessing. Only one of you works at a time: while you wait on an ask, the teammate works; do not edit files while a teammate is answering you.\n\nYour own step comes in chain order, and Queen tells you when it is your turn. When a teammate asks you something outside your step, answer it, and do not start your step's work early.`);
  parts.push(skillsSection(worker));
  parts.push(`## Original work order\n\n${workOrder}\n\nDurable original: ${workOrderPath || '[snapshot work-order.md]'}`);
  if (worker.ending_prompt?.trim()) parts.push(`## Ending instructions\n\n${worker.ending_prompt.trim()}`);
  return parts.filter(Boolean).join('\n\n');
}

// The prompt that starts a worker's step. `brief` is empty when the worker's session
// already exists (it answered an ask earlier, or this is a repair pass).
export function buildStepPrompt({ worker, brief, position, total, previous, beforeReport, repair, notes, next, evaluator, loopPass }) {
  const parts = [brief];
  if (beforeReport) parts.push(`## Before-run report\n\n${beforeReport}`);
  if (notes) parts.push(`## Messages waiting for you\n\n${notes}`);
  const lines = [`It is your turn: step ${position} of ${total}${loopPass && loopPass.pass > 1 ? `, pass ${loopPass.pass} of ${loopPass.max_passes}` : ''}.`];
  if (repair) lines.push(`**${repair.from}** reviewed the work and sent it back to you for repair:\n\n${repair.feedback}\n\nFix what it found. Ask ${repair.from} if a finding is unclear.`);
  else if (previous) lines.push(`**${previous.from}** finished the step before yours with this message:\n\n${previous.text}`);
  else lines.push('You start the chain: work from the work order.');
  if (evaluator) {
    lines.push(`You review the work against these acceptance criteria:\n\n${evaluator.criteria}\n\nDecide with exactly one command, then end your turn:\n- \`queenctl loop complete "<evidence>"\` accepts the work: what you checked and how.${next ? ` Your final message then goes to **${next.id}**.` : ' Your final message is then the job\'s result.'}\n- \`queenctl loop repair "<feedback>"\` sends it back to **${evaluator.target}** for another pass: concrete findings it can act on.${evaluator.pass >= evaluator.max_passes ? ' This is the last allowed pass: repairing now fails the job.' : ''}\n\nBoth accept \`-f <file>\` for long text. You may ask ${evaluator.target} or other teammates questions before you decide.`);
  } else if (next) {
    lines.push(`When your step is done, end your turn with a final message for **${next.id}** (${next.name}), who works next: what you did, where (paths), what it needs to know, and anything unresolved. Queen passes it on verbatim, so make it self-contained. No handoff command or file is needed.`);
  } else {
    lines.push('You are the last step. When the work order is done and verified, end your turn with a final message summarizing what was built and verified, what changed after teammates\' input, and anything unresolved. It is the job\'s result.');
  }
  lines.push('If the work cannot be done, run `queenctl complete --blocked "<reason>"` and stop.');
  parts.push(`## Your step\n\n${lines.join('\n\n')}`);
  return parts.filter(Boolean).join('\n\n');
}

export const STEP_NUDGE = 'Your turn ended without a final message, so Queen has nothing to pass on. Do not redo the work: write the final message for your step now (what you did, where, what the next worker needs to know). If you are blocked, run `queenctl complete --blocked "<reason>"`.';
export const STEP_RETRY_NOTE = 'Your previous attempt at this step stopped before it finished, because of a process or provider failure rather than anything in your work. It may have left partial changes in the project. Inspect the current state, continue from where it stopped without redoing finished work, and finish your step as instructed.';
export const EVALUATOR_NUDGE = 'Your turn ended without a review decision, so nothing has been recorded. Do not redo the review: run exactly one of `queenctl loop complete "<evidence>"` to accept or `queenctl loop repair "<feedback>"` to send the work back, then end your turn.';

export function clipStepMessage(text) {
  return text.length > STEP_MESSAGE_LIMIT ? `${text.slice(0, STEP_MESSAGE_LIMIT)}\n\n[Cut at ${STEP_MESSAGE_LIMIT} characters.]` : text;
}
