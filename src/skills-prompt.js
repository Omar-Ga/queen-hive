// How assigned skills appear in a worker's prompt. A short skill (its SKILL.md body at
// most SKILL_INLINE_LIMIT characters) is written into the prompt, so a worker cannot skip
// reading it; a longer one is listed with its snapshot path and read on demand.
export const SKILL_INLINE_LIMIT = 2_000;

// The SKILL.md text without its frontmatter.
export function skillBody(markdown) {
  const text = String(markdown || '').replace(/^﻿/, '');
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return (match ? text.slice(match[0].length) : text).trim();
}

export function inlineSkillText(markdown) {
  const body = skillBody(markdown);
  return body && body.length <= SKILL_INLINE_LIMIT ? body : null;
}

const asSkill = (skill) => (typeof skill === 'string' ? { id: skill } : skill);
const pathOf = (s) => s.snapshotPath || `[snapshot skills/${s.id}/SKILL.md]`;

// `intro` is the sentence placed before the path-listed skills.
export function skillsSection(skills, { intro, heading = '## Assigned skills' } = {}) {
  if (!Array.isArray(skills) || !skills.length) return '';
  const all = skills.map(asSkill);
  const inline = all.filter((s) => s.inline);
  const listed = all.filter((s) => !s.inline);
  const parts = [heading];
  if (listed.length) {
    parts.push(intro || 'Before starting, read the SKILL.md file of every skill assigned to you at the paths below, then apply only the ones relevant to the task.');
    parts.push(listed.map((s) => `- **${s.name || s.id}**: ${s.description || 'Assigned skill'}\n  Path: ${pathOf(s)}`).join('\n'));
  }
  if (inline.length) {
    parts.push(`${listed.length ? 'These short skills are reproduced in full' : 'Your assigned skills are reproduced in full below'}; apply the ones relevant to the task. Supporting files they mention are in the skill's folder.`);
    for (const s of inline) parts.push(`### ${s.name || s.id}\n\n${s.description ? `${s.description}\n\n` : ''}File: ${pathOf(s)}\n\n${s.inline}`);
  }
  return parts.join('\n\n');
}
