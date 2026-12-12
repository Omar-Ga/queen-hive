// queenctl personality: show, list or switch the Queen's personality. Local
// files only (see personality.js), so it works while the service is down.
import {
  DEFAULT_PERSONALITY, activePersonalityId, loadPersonalities, personalityListing,
  setActivePersonality, shippedPersonalityDir,
} from './personality.js';

export async function personalityCommand(args, { dataDir }) {
  const [action = 'show', id, ...extra] = args;
  if (extra.length) return false;
  if (action === 'list') {
    if (id) return false;
    process.stdout.write(`${JSON.stringify(await personalityListing(dataDir))}\n`);
    return true;
  }
  if (action === 'show') {
    const personalities = await loadPersonalities(dataDir);
    const active = await activePersonalityId(dataDir);
    let chosen = personalities.get(id || active);
    if (!chosen && id) throw new Error(`Unknown personality '${id}'. See queenctl personality list.`);
    if (!chosen) {
      process.stderr.write(`Active personality '${active}' was not found; showing '${DEFAULT_PERSONALITY}'.\n`);
      chosen = personalities.get(DEFAULT_PERSONALITY);
    }
    if (!chosen) throw new Error(`No personality files found in ${shippedPersonalityDir}.`);
    process.stdout.write(chosen.text.endsWith('\n') ? chosen.text : `${chosen.text}\n`);
    return true;
  }
  if (action === 'use') {
    if (!id) return false;
    process.stdout.write(`${JSON.stringify(await setActivePersonality(dataDir, id))}\n`);
    return true;
  }
  return false;
}
