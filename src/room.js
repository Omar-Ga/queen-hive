// Team room: the workers of a room-mode workflow talk to each other through Queen
// instead of handing files down a chain. Queen starts the first worker with the work
// order; any worker can `queenctl ask` a teammate (Queen resumes that teammate's own
// native session with the question and returns its final message) or `queenctl tell`
// one (a note it sees at its next step, or at its next turn when idle). The job ends
// when a worker runs `queenctl complete`. This module holds the room's prompts, rules
// and per-job broker state; service.js runs the turns.

export const ROOM_ANSWER_LIMIT = 1_500;
export const ROOM_MESSAGE_LIMIT = 20_000;
// Agent-to-agent nesting: a worker answering an ask may ask once more, not deeper.
// Queen's own dispatch of the starting worker is level 0.
export const ROOM_MAX_DEPTH = 2;

export function roomCommands() {
  return [
    '- `queenctl peers` lists your teammates.',
    '- `queenctl ask <teammate> "<message>"` sends a teammate a prompt and waits for its answer, which is printed. It can take several minutes: run it in the foreground with a long timeout (at least 15 minutes) and do not background it. If your shell returns before the answer, run the same command again: it keeps waiting on the same answer and never sends a second prompt. Use `-f <file>` for a long message.',
    '- `queenctl tell <teammate> "<message>"` leaves a note without waiting. A teammate that is working sees it at its next step; an idle one sees it when it next works.',
    '- `queenctl read <teammate>` prints that teammate\'s last message without disturbing it.',
  ].join('\n');
}

function rosterLines(roster, selfId) {
  return roster.map((w, i) => `- **${w.id}**${w.id === selfId ? ' (you)' : ''}: ${w.name}${w.summary ? ` — ${w.summary}` : ''}${i === 0 ? ' (starts the job)' : ''}`).join('\n');
}

// First line of the worker's instructions, as a one-line role summary for teammates.
export function roleSummary(worker) {
  const line = String(worker.instructions || '').split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) || '';
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

function skillsSection(worker) {
  if (!Array.isArray(worker.skills) || !worker.skills.length) return '';
  return '## Assigned skills\n\nBefore starting, read the SKILL.md file of every skill assigned to you at the paths below, then apply only the ones relevant to the task.\n\n' + worker.skills.map((skill) => {
    const s = typeof skill === 'string' ? { id: skill } : skill;
    return `- **${s.name || s.id}**: ${s.description || 'Assigned skill'}\n  Path: ${s.snapshotPath || `[snapshot skills/${s.id}/SKILL.md]`}`;
  }).join('\n');
}

// The context every room worker gets on its first turn, whether it starts the job or
// is first asked something. Later turns only carry the new message.
export function buildRoomBrief({ worker, roster, workOrder, workOrderPath, jobId, starter, flow }) {
  const parts = [worker.instructions || ''];
  parts.push(`## Team room\n\nYou are **${worker.id}** in a team room for Queen job ${jobId || '[job ID]'}. Your teammates are other AI agents, each with its own session; you work on the same project files, and you talk through Queen:\n\n${roomCommands()}\n\nTeam:\n${rosterLines(roster, worker.id)}${flow ? `\n\nUsual flow: ${flow}. It is a guide, not a rule: ask whoever can help.` : ''}\n\nSend focused prompts and summaries, not transcripts or whole files: teammates can read the project files themselves, so point at paths and lines. When a teammate owns a decision (for example the rules or the spec), ask it instead of guessing. Only one of you works at a time: while you wait on an ask, the teammate works; do not edit files while a teammate is answering you.`);
  parts.push(skillsSection(worker));
  parts.push(`## Original work order\n\n${workOrder}\n\nDurable original: ${workOrderPath || '[snapshot work-order.md]'}`);
  if (worker.ending_prompt?.trim()) parts.push(`## Ending instructions\n\n${worker.ending_prompt.trim()}`);
  parts.push(starter
    ? '## Finishing\n\nYou start the job. Drive it to the end with your teammates. When the work order is done and verified, run `queenctl complete "<summary>"` (or `-f <file>`): what was built and verified, what changed after teammates\' input, and anything unresolved. If the work cannot be done, run `queenctl complete --blocked "<reason>"`. The job ends only through one of these commands.'
    : '## Finishing\n\nAnswer what you are asked; your final message is returned to the teammate that asked. Any teammate may finish the whole job with `queenctl complete "<summary>"` when the work order is done and verified, or `queenctl complete --blocked "<reason>"` when it cannot be done; normally the worker that started the job does this.');
  return parts.filter(Boolean).join('\n\n');
}

export function buildAskPrompt({ from, text, notes, brief }) {
  return [brief, notes, `[Message from ${from}, sent with queenctl ask]: ${text}`,
    `Answer in your final message. It is returned verbatim to ${from}, so make it self-contained and concise (under ${ROOM_ANSWER_LIMIT} characters). Use your tools first if you need to check something, but answer promptly: asks have a time limit.`]
    .filter(Boolean).join('\n\n');
}

export function formatNotes(messages) {
  if (!messages.length) return '';
  return messages.map((m) => m.kind === 'answer'
    ? `[Late answer from ${m.from_id} to your earlier ask]: ${m.text}`
    : `[Note from ${m.from_id}]: ${m.text}`).join('\n\n');
}

// What a live-delivery hook prints for the CLI that runs it. An empty inbox prints
// what each CLI treats as "nothing to add".
export function hookOutput(cli, notes) {
  if (cli === 'agy') return JSON.stringify(notes ? { injectSteps: [{ systemMessage: { systemMessage: `Messages from your teammates, delivered while you work:\n${notes}` } }] } : {});
  if (!notes) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `Messages from your teammates, delivered while you work:\n${notes}` } });
}

export const ROOM_NUDGE = 'Your turn ended, but the job is not finished: nothing completed it. Continue the work: ask or tell teammates what you need, and when the work order is done and verified run `queenctl complete "<summary>"` (or `queenctl complete --blocked "<reason>"` if it cannot be done).';

// Per-job broker state, kept in memory while the job runs.
export function createRoomState() {
  return {
    busy: new Map(),     // worker id -> { from, key, ask_id } for the ask it is answering
    asks: new Map(),     // ask id -> { from, to, text, key, status, answer, error, at, promise, waiting }
    answered: new Map(), // `${from}|${to}|${text}` -> { at, ask_id } for the answer cache
    depth: new Map(),    // execution id -> nesting depth of that turn
    stack: [],           // active execution ids, innermost last
    turns: 0,
  };
}

// Live delivery: each CLI runs `queenctl room inbox --hook <cli>` between steps, which
// drains the worker's undelivered notes. Claude takes the hook per run in --settings;
// Codex per run with -c (a "session flags" hook, which Codex runs only once its exact
// content is trusted in ~/.codex/config.toml); AGY loads `.agents/hooks.json` from the
// job record directory Queen already adds with --add-dir. Nothing goes in the project.
export function liveHookCommand(queenctlPath, cli) {
  return `${JSON.stringify(queenctlPath)} room inbox --hook ${cli}`;
}
export function claudeHookSettings(command) {
  return JSON.stringify({ hooks: { PostToolUse: [{ matcher: '*', hooks: [{ type: 'command', command }] }] } });
}
export function codexHookConfig(command) {
  return `hooks.PostToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(command)}}]}]`;
}
export function agyHooksFile(command) {
  return JSON.stringify({ 'queen-room-inbox': { PreInvocation: [{ type: 'command', command }] } }, null, 1);
}
