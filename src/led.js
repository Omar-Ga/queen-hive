// Queen-led jobs (workflow modes `led` and `led-direct`): the Queen plays the user.
// Queen starts the first worker with the work order; when its turn ends, its final
// message is its report to the Queen and the job stays open. The Queen can then reply
// to any worker as a user would (`queenctl reply`): Queen resumes that worker's own
// native session with the message and returns its final message. A worker that has
// not run yet is started by its first reply. The job ends when the Queen closes it.
//   led         the Queen is the hub: workers do not contact each other, she relays.
//   led-direct  workers may also ask and tell each other (the room's commands).
// Prompts and rules live here; service.js runs the turns on the room broker.
import { roomCommands, roleSummary } from './room.js';

export const LED_HOLD_TIMEOUT_MS = 1_800_000;
export const isLedMode = (mode) => mode === 'led' || mode === 'led-direct';

function team(roster, selfId) {
  return roster.map((w, i) => `- **${w.id}**${w.id === selfId ? ' (you)' : ''}: ${w.name}${w.summary ? ` — ${w.summary}` : ''}${i === 0 ? ' (starts the job)' : ''}`).join('\n');
}

// The context a worker gets on its first turn, whether it starts the job or is first
// written to by the Queen. Later turns only carry the new message.
export function buildLedBrief({ worker, roster, workOrder, workOrderPath, jobId, direct, starter }) {
  const parts = [worker.instructions || ''];
  const others = roster.filter((w) => w.id !== worker.id);
  parts.push(`## Working for the Queen\n\nYou are **${worker.id}** on Queen job ${jobId || '[job ID]'}. The Queen is an AI agent working on behalf of the user: she gave you this work, she does not read your code, and she relies on what you tell her. Your final message each turn is delivered to her as your report, the way you would report to a user: say what you did, what you verified and how, what is missing or still uncertain, and any assumption you made. Be accurate rather than reassuring: she cannot check your claims.\n\nShe may reply with questions or requests, exactly as a user would ("did you do X?", "please also fix Y", "reviewer found Z"). Answer questions directly. When she asks for a change, make it, verify it, and report what changed. You keep your own session, so earlier context is still yours.`);
  if (others.length) {
    parts.push(direct
      ? `## Teammates\n\n${team(roster, worker.id)}\n\nYou may consult teammates directly when it helps (they are other AI agents with their own sessions on the same project files):\n\n${roomCommands()}\n\nThe Queen still hears only your final message, so include in it what came out of those exchanges. Only one of you works at a time.`
      : `## Teammates\n\n${team(roster, worker.id)}\n\nYou do not contact teammates yourself. Anything that should reach one goes through the Queen: put it in your final message and she relays it.`);
  }
  if (Array.isArray(worker.skills) && worker.skills.length) {
    parts.push('## Assigned skills\n\nBefore starting, read the SKILL.md file of every skill assigned to you at the paths below, then apply only the ones relevant to the task.\n\n' + worker.skills.map((skill) => {
      const s = typeof skill === 'string' ? { id: skill } : skill;
      return `- **${s.name || s.id}**: ${s.description || 'Assigned skill'}\n  Path: ${s.snapshotPath || `[snapshot skills/${s.id}/SKILL.md]`}`;
    }).join('\n'));
  }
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

export const LED_NUDGE = 'Your turn ended without a report. Reply with your report to the Queen: what you did, what you verified, and anything missing or uncertain.';

export { roleSummary };
