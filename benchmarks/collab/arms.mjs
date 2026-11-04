// The benchmark arms. Every arm uses the same weak models and the same work order; only the
// organisation differs. `solo-*` is the baseline: one worker doing everything itself.
const HAIKU = { type: 'claude', model: 'haiku', effort: 'medium' };
const LUNA = { type: 'codex', model: 'gpt-6-luna', effort: 'high' };
const FLASH = { type: 'agy', model: 'gemini-3.8-flash-medium' };

const SELF_CHECK = 'Before you finish, re-read SPEC.md rule by rule and compare each rule with your code; write your own edge-case checks (boundaries, ties, empty and invalid inputs) in a scratch file outside this folder and fix every difference you find.';
const CODER = 'You write the implementation in solution.js and get the visible examples passing.';
const REVIEWER = 'You audit solution.js against SPEC.md rule by rule. Read the spec independently of how the code is written. Write adversarial checks in a scratch file outside the project folder, and fix every deviation you find directly in solution.js. Report what you changed.';
const REVIEWER_REPORT = 'You audit solution.js against SPEC.md. Do not edit solution.js. Work out, from the spec alone, concrete inputs where the code would give a different result, run the code on them, and report only real mismatches as: input, what the spec requires (quote the rule), what the code returned. If you find none, say so in one line. Be brief: keep your report under 300 words.';
const PROBER = 'You hunt for failures. Take the boundary values, ties, rounding cases, empty and invalid inputs the spec implies, work out the expected answer from the spec by hand, run solution.js on them and fix any mismatch in solution.js. Report what you changed.';

const node = (id, name, model, instructions, x) => ({ id, name, ...model, instructions, position: { x, y: 120 } });
const edges = (ids) => ids.slice(1).map((id, i) => ({ id: `e${i}`, source: ids[i], target: id }));
const team = (name, mode, coderText) => {
  const nodes = [node('coder', 'Coder', HAIKU, coderText, 100), node('reviewer', 'Reviewer', LUNA, REVIEWER, 400), node('prober', 'Prober', FLASH, PROBER, 700)];
  return { name, mode, nodes, edges: edges(nodes.map((n) => n.id)) };
};

const lean = (name, mode, coderText) => {
  const nodes = [node('coder', 'Coder', HAIKU, coderText, 100), node('reviewer', 'Reviewer', LUNA, REVIEWER, 400)];
  return { name, mode, nodes, edges: edges(nodes.map((n) => n.id)) };
};

// Cost tiers for the token report. The weak models stand in for real ones in the trials:
// Luna/Haiku play the expensive "smart" tier, Gemini Flash the cheap tier.
export const TIER_OF_MODEL = { claude: 'smart', codex: 'smart', agy: 'cheap' };
const flashTeam = (name, mode, coderText) => {
  const nodes = [node('coder', 'Coder', FLASH, coderText, 100), node('reviewer', 'Reviewer', LUNA, REVIEWER, 400)];
  return { name, mode, nodes, edges: edges(nodes.map((n) => n.id)) };
};

export const ARMS = {
  'flash-room-report': { workflow: (label) => { const w = flashTeam(`bench ${label}`, 'room', `${CODER} When the visible examples pass, ask the Reviewer to audit your code against the spec. It reports mismatches but does not edit; you decide which are real, fix them yourself, and ask again only if you changed something significant. Finish when it reports nothing left.`); w.nodes[1].instructions = REVIEWER_REPORT; return w; } },
  'flash-chain': { workflow: (label) => flashTeam(`bench ${label}`, 'chain', CODER) },
  'flash-room': { workflow: (label) => flashTeam(`bench ${label}`, 'room', `${CODER} When the visible examples pass, ask the Reviewer to audit your code against the spec, apply what it reports (decide yourself if it disagrees with the spec), and finish once it has nothing left to fix.`) },
  'chain-lean': { workflow: (label) => lean(`bench ${label}`, 'chain', CODER) },
  'room-lean': { workflow: (label) => lean(`bench ${label}`, 'room', `${CODER} When the visible examples pass, ask the Reviewer to audit your code against the spec, apply what it reports (decide yourself if it disagrees with the spec), and finish once it has nothing left to fix.`) },
  'solo-haiku': { workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', HAIKU, `${CODER} ${SELF_CHECK}`, 100)], edges: [] }) },
  'solo-luna': { workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', LUNA, `${CODER} ${SELF_CHECK}`, 100)], edges: [] }) },
  'solo-flash': { workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', FLASH, `${CODER} ${SELF_CHECK}`, 100)], edges: [] }) },
  chain: { workflow: (label) => team(`bench ${label}`, 'chain', CODER) },
  room: { workflow: (label) => team(`bench ${label}`, 'room', `${CODER} When the visible examples pass, ask the Reviewer to audit your code against the spec and the Prober to hunt for failures, apply what they report (decide yourself if they disagree with the spec), and finish once both have nothing left to fix.`) },
};
