// The benchmark arms. Every arm uses the same weak models and the same work order; only the
// organisation differs. `solo-*` is the baseline: one worker doing everything itself.
import { loadCatalog, templateWorkflow } from '../../src/catalog.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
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

// Spec-hiding arms: the coder never sees SPEC.md. The spec lives with the Owner (the smart agent),
// as the requirements live with the Queen or the user in real use.
const OWNER_ROOM = (spec) => `You own the specification for this job; the Coder cannot see it. It is reproduced below. Answer the Coder's questions precisely, quoting the rule text, and say plainly when the spec is silent. Do not write or edit code yourself.\n\n--- SPECIFICATION ---\n${spec}`;
const OWNER_CHAIN = (spec) => `You own the specification for this job; the Coder who works after you cannot see it and receives only your handoff. Write the handoff the Coder needs to implement it correctly: every rule, edge case and error condition. Do not write or edit code yourself.\n\n--- SPECIFICATION ---\n${spec}`;
const BLIND_CODER = 'You write the implementation in solution.js and get the visible examples passing. There is no written specification available to you: the examples show the expected behaviour.';
const OWNER_CODER_ROOM = `You write the implementation in solution.js and get the visible examples passing. You do not have the specification: the Owner does. Before you start and whenever a rule is unclear, ask the Owner (for example: "list every rule, edge case and error condition I must implement"), then implement exactly what it says. When you think you are done, ask the Owner whether anything in your approach contradicts the spec, and finish.`;
const OWNER_CODER_CHAIN = 'You write the implementation in solution.js from the Owner\'s handoff and get the visible examples passing. Re-read the handoff rule by rule and test your own edge cases before you finish.';
const ownerTeam = (name, mode, ownerText, coderText, ownerModel = LUNA) => {
  const owner = node('owner', 'Owner', ownerModel, ownerText, 100), coder = node('coder', 'Coder', FLASH, coderText, 400);
  // a room starts with its first worker: the coder; a chain starts with the owner
  const nodes = mode === 'room' ? [coder, { ...owner, position: { x: 400, y: 120 } }] : [owner, coder];
  return { name, mode, nodes, edges: edges(nodes.map((n) => n.id)) };
};

// The shipped `owner-and-coder` template, used as shipped: Flash on the Coder, Haiku on the Spec Owner, and the
// spec appended to the Owner's instructions the way a user would add their requirements.
const catalog = loadCatalog(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../catalog'));
const fromTemplate = (label, spec) => {
  const wf = templateWorkflow(catalog.templates.get('owner-and-coder'), catalog.agents, { type: 'agy' });
  const [coder, owner] = wf.nodes;
  Object.assign(coder, { type: 'agy', model: FLASH.model, effort: '' });
  Object.assign(owner, { type: 'claude', model: HAIKU.model, effort: HAIKU.effort, instructions: `${owner.instructions}\n\n--- REQUIREMENTS ---\n${spec}` });
  return { ...wf, name: `bench ${label}` };
};

// A second cheap coder: Codex gpt-6-luna at low effort (instead of Gemini Flash), same Haiku Owner.
const LUNA_LOW = { type: 'codex', model: 'gpt-6-luna', effort: 'low' };
const lunaLowTemplate = (label, spec) => {
  const wf = fromTemplate(label, spec);
  Object.assign(wf.nodes[0], LUNA_LOW);
  return wf;
};

// Same weak coder, but told to have the Owner check the finished work against the requirements.
const CHECK_SUFFIX = '\n\nBefore you finish: when the visible examples pass, ask the Owner to check your implementation against the requirements. Tell it which file to read; it will report concrete mismatches (input, required result, actual result). Fix every one and ask once more if you changed anything significant. Finish when it reports nothing left.';
const lunaLowChecked = (label, spec) => {
  const wf = lunaLowTemplate(label, spec);
  wf.nodes[0].instructions += CHECK_SUFFIX;
  return wf;
};

// A third cheap coder and Owner pairing: Claude Haiku at low effort codes, Codex Luna (high) is the Owner.
const HAIKU_LOW = { type: 'claude', model: 'haiku', effort: 'low' };
const haikuLowTemplate = (label, spec) => {
  const wf = fromTemplate(label, spec);
  Object.assign(wf.nodes[0], HAIKU_LOW);
  Object.assign(wf.nodes[1], { type: 'codex', model: LUNA.model, effort: LUNA.effort });
  return wf;
};

// Queen-led arms: the benchmark's Queen (queen.mjs, Claude Haiku) holds the spec, writes the work order, submits,
// and talks to the workers with queenctl wait / reply / close. The coder is the cheap model; the reviewer (Luna)
// is the mid-range one and only reports.
const QUEEN_CODER = 'You write the implementation in solution.js and get the visible examples passing.';
const QUEEN_REVIEWER = 'You review the implementation against the requirements the Queen gives you. Read and run the code, try the cases that matter, and report concrete mismatches only: the input, what the requirement says and what the code does. Do not edit solution.js. If you find none, say so in one line. Keep reports under 300 words.';
const queenFlow = (name, mode, reviewer) => {
  const nodes = reviewer ? [node('coder', 'Coder', FLASH, QUEEN_CODER, 100), node('reviewer', 'Reviewer', LUNA, QUEEN_REVIEWER, 400)] : [node('coder', 'Coder', FLASH, QUEEN_CODER, 100)];
  return { name, mode, nodes, edges: edges(nodes.map((n) => n.id)) };
};

export const ARMS = {
  'queen-base': { hideSpec: true, queen: 'base', workflow: (label) => queenFlow(`bench ${label}`, 'room', false) },
  'queen-hub': { hideSpec: true, queen: 'hub', workflow: (label) => queenFlow(`bench ${label}`, 'room', true) },
  // NOTE: the old team room (a worker starts and completes the job itself) was removed. The arms below
  // that use mode 'room' with no Queen (flash-owner-room*, flash-room*, room-lean, room) now open a
  // Queen room and need a `queen:` driver before they can run again; their recorded results stand.
  'queen-direct': { hideSpec: true, queen: 'direct', workflow: (label) => queenFlow(`bench ${label}`, 'led-direct', true) },
  'haikulow-solo': { workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', HAIKU_LOW, `${CODER} ${SELF_CHECK}`, 100)], edges: [] }) },
  'haikulow-blind': { hideSpec: true, workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', HAIKU_LOW, BLIND_CODER, 100)], edges: [] }) },
  'haikulow-template-room': { hideSpec: true, workflow: haikuLowTemplate },
  'lunalow-checked-room': { hideSpec: true, workflow: lunaLowChecked },
  'lunalow-solo': { workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', LUNA_LOW, `${CODER} ${SELF_CHECK}`, 100)], edges: [] }) },
  'lunalow-blind': { hideSpec: true, workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', LUNA_LOW, BLIND_CODER, 100)], edges: [] }) },
  'lunalow-template-room': { hideSpec: true, workflow: lunaLowTemplate },
  'flash-template-room': { hideSpec: true, workflow: fromTemplate },
  'flash-owner-room-h': { hideSpec: true, workflow: (label, spec) => ownerTeam(`bench ${label}`, 'room', OWNER_ROOM(spec), OWNER_CODER_ROOM, HAIKU) },
  'flash-owner-chain-h': { hideSpec: true, workflow: (label, spec) => ownerTeam(`bench ${label}`, 'chain', OWNER_CHAIN(spec), OWNER_CODER_CHAIN, HAIKU) },
  'blind-flash': { hideSpec: true, workflow: (label) => ({ name: `bench ${label}`, mode: 'chain', nodes: [node('solo', 'Solo', FLASH, BLIND_CODER, 100)], edges: [] }) },
  'flash-owner-room': { hideSpec: true, workflow: (label, spec) => ownerTeam(`bench ${label}`, 'room', OWNER_ROOM(spec), OWNER_CODER_ROOM) },
  'flash-owner-chain': { hideSpec: true, workflow: (label, spec) => ownerTeam(`bench ${label}`, 'chain', OWNER_CHAIN(spec), OWNER_CODER_CHAIN) },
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
