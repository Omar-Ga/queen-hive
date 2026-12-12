// Jobs are rooms the Queen leads. She spawns workers and writes to them; each turn's
// final message is the worker's report to her, and the job stays open until she
// closes it. Workers talk to each other only when `peers` allows it. Prompts and rules
// live here; service.js runs the turns on the room broker (src/room.js).
import { roomCommands, roleSummary } from './room.js';
import { skillsSection } from './skills-prompt.js';

// A room nobody is working in, and that the Queen has not touched (spawn, send, wait,
// keep), for this long closes itself so its target is not held forever. Long runs wait
// out quota resets, so it is generous; `queenctl keep` extends it for a planned pause.
export const LED_HOLD_TIMEOUT_MS = 14_400_000;
// How long a worker's `queenctl ask queen` waits before it is told to carry on. Kept
// under the idle watchdog (10 minutes without output stops a worker as stalled).
export const QUEEN_ANSWER_WAIT_MS = 480_000;
// 'room' is the mode; 'led' and 'led-direct' are its older names, still found on stored jobs.
export const isLedMode = (mode) => mode === 'room' || mode === 'led' || mode === 'led-direct';

function team(roster, selfId) {
  return roster.map((w) => `- **${w.id}**${w.id === selfId ? ' (you)' : ''}: ${w.name}${w.summary ? ` — ${w.summary}` : ''}`).join('\n');
}

// The context a worker gets on its first turn, whether it starts the job or is first
// written to by the Queen. Later turns only carry the new message.
export function buildLedBrief({ worker, roster, workOrder, workOrderPath, jobId, direct, starter, peers }) {
  const parts = [worker.instructions || ''];
  // `peers` are the teammates this worker may contact (the service enforces it); a
  // worker with none does not learn that other workers exist.
  const visible = peers ?? (direct ? roster.filter((w) => w.id !== worker.id) : []);
  parts.push(`## Working for the Queen\n\nYou are **${worker.id}** on Queen job ${jobId || '[job ID]'}. The Queen is an AI agent working on behalf of the user: she gave you this work, she does not read your code, and she relies on what you tell her. Your final message each turn is delivered to her as your report, the way you would report to a user: say what you did, what you verified and how, what is missing or still uncertain, and any assumption you made. Be accurate rather than reassuring: she cannot check your claims.\n\nShe may reply with questions or requests, exactly as a user would ("did you do X?", "please also fix Y", "reviewer found Z"). Answer questions directly. When she asks for a change, make it, verify it, and report what changed. You keep your own session, so earlier context is still yours.\n\nWhen a requirement is unclear and guessing would be risky, ask her instead of assuming: \`queenctl ask queen "<question>"\` waits for her answer and prints it (run it in the foreground with a timeout of at least 10 minutes). Ask one focused question at a time and only when it changes what you build. If it reports that she has not answered yet, continue with your best assumption and state it in your report.`);
  if (visible.length) {
    parts.push(`## Teammates\n\n${team([worker, ...visible], worker.id)}\n\nYou may consult these teammates directly when it helps (they are other AI agents with their own sessions on the same project files):\n\n${roomCommands()}\n\nThe Queen still hears only your final message, so include in it what came out of those exchanges.`);
  } else if (roster.length > 1 && peers === undefined) {
    parts.push(`## Teammates\n\n${team(roster, worker.id)}\n\nYou do not contact teammates yourself. Anything that should reach one goes through the Queen: put it in your final message and she relays it.`);
  }
  parts.push(skillsSection(worker.skills));
  if (worker.paths?.length) parts.push(`## Files you may change\n\nChange only files matching: ${worker.paths.map((p) => `\`${p}\``).join(', ')} (relative to the project root). Reading anything is fine. The service compares the project before and after each of your turns and reports changes outside these paths to the Queen.`);
  parts.push(`## Original work order\n\n${workOrder}\n\nDurable original: ${workOrderPath || '[snapshot work-order.md]'}`);
  if (worker.ending_prompt?.trim()) parts.push(`## Ending instructions\n\n${worker.ending_prompt.trim()}`);
  parts.push(starter
    ? '## Finishing\n\nYou start the job. Do the work, verify it, and end your turn with your report to the Queen. Do not run queenctl complete: the Queen decides when the job is done. If the work cannot be done, run `queenctl complete --blocked "<reason>"`.'
    : '## Finishing\n\nDo what the Queen asks and end your turn with your report to her. Do not run queenctl complete.');
  return parts.filter(Boolean).join('\n\n');
}

export function buildReplyPrompt({ text, notes, brief }) {
  return [brief, notes, `[Message from the Queen]: ${text}`,
    'Reply in your final message; it is delivered to the Queen. Do the work first if she asked for a change or a check, then report what you did and verified. Be concise and accurate.']
    .filter(Boolean).join('\n\n');
}


export { roleSummary };
