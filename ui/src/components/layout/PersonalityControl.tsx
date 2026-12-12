import React, { useCallback, useEffect, useState } from 'react';
import { FiCheck, FiSmile, FiZap } from 'react-icons/fi';

// The Queen's personality, as queenctl personality shows it. The Queen reads
// it when she starts a conversation, so a change here applies from the next
// one. Autopilot is a shipped personality; switching it off returns to the
// personality that was active before it.
interface Personality { id: string; name: string; description: string; source: 'shipped' | 'user' }
interface Listing { active: string; personalities: Personality[] }

const AUTOPILOT = 'autopilot';
const BEFORE_KEY = 'queen.personalityBeforeAutopilot';

export const PersonalityControl: React.FC = () => {
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      let response = await fetch('/v1/personalities');
      // The first load can race the app's browser-session setup.
      if (response.status === 401 && (await fetch('/v1/session')).ok) response = await fetch('/v1/personalities');
      if (!response.ok) throw new Error('Could not load personalities.');
      setListing(await response.json());
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Could not load personalities.');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // The user's switch: shipped catalog agents and templates in the Queen's listings (off by default).
  const [shipped, setShipped] = useState<boolean | null>(null);
  const loadShipped = useCallback(async () => {
    try {
      const response = await fetch('/v1/settings/shipped-templates');
      if (response.ok) setShipped(Boolean((await response.json()).enabled));
    } catch { /* shown as unknown */ }
  }, []);
  useEffect(() => { void loadShipped(); }, [loadShipped]);
  const toggleShipped = async () => {
    if (shipped === null) return;
    setSaving(true);
    try {
      const response = await fetch('/v1/settings/shipped-templates', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: !shipped }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Could not change the setting.');
      setShipped(Boolean(data.enabled));
      setError(null);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Could not change the setting.');
    } finally {
      setSaving(false);
    }
  };

  const choose = async (id: string) => {
    if (!listing || id === listing.active) return;
    if (id === AUTOPILOT) {
      try { localStorage.setItem(BEFORE_KEY, listing.active); } catch { /* storage is optional */ }
    }
    setSaving(true);
    try {
      const response = await fetch('/v1/personality', {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Could not change the personality.');
      setListing(data);
      setError(null);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Could not change the personality.');
    } finally {
      setSaving(false);
    }
  };

  const toggleAutopilot = () => {
    if (!listing) return;
    if (listing.active !== AUTOPILOT) return void choose(AUTOPILOT);
    let before = 'default';
    try { before = localStorage.getItem(BEFORE_KEY) || 'default'; } catch { /* storage is optional */ }
    void choose(listing.personalities.some((p) => p.id === before && p.id !== AUTOPILOT) ? before : 'default');
  };

  const active = listing?.personalities.find((p) => p.id === listing.active);
  const autopilot = listing?.active === AUTOPILOT;
  const hasAutopilot = listing?.personalities.some((p) => p.id === AUTOPILOT);

  return (
    <details className={`personality ${autopilot ? 'autopilot' : ''}`} onToggle={(event) => { if ((event.target as HTMLDetailsElement).open) { void load(); void loadShipped(); } }}>
      <summary title="The Queen's personality">
        {autopilot ? <FiZap aria-hidden="true" /> : <FiSmile aria-hidden="true" />}
        <span>{active ? active.name : listing ? listing.active : 'Queen'}</span>
      </summary>
      <div className="personality-popover">
        {hasAutopilot && (
          <label className="personality-autopilot">
            <input type="checkbox" role="switch" aria-label="Autopilot" checked={autopilot} disabled={saving} onChange={toggleAutopilot} />
            <span>
              <strong>Autopilot</strong>
              <small>The Queen plans, picks the workflow, runs it, checks the result and reruns on her own, then reports back.</small>
            </span>
          </label>
        )}
        <strong className="personality-heading">Personality</strong>
        <ul className="personality-list">
          {listing?.personalities.filter((p) => p.id !== AUTOPILOT).map((p) => (
            <li key={p.id}>
              <button type="button" className={p.id === listing.active ? 'selected' : ''} aria-pressed={p.id === listing.active} disabled={saving} onClick={() => void choose(p.id)}>
                <span className="personality-name">{p.name}{p.source === 'user' && <em>yours</em>}</span>
                {p.description && <small>{p.description}</small>}
                {p.id === listing.active && <FiCheck className="personality-check" aria-hidden="true" />}
              </button>
            </li>
          ))}
        </ul>
        <label className="personality-autopilot">
          <input type="checkbox" role="switch" aria-label="Shipped templates" checked={Boolean(shipped)} disabled={saving || shipped === null} onChange={() => void toggleShipped()} />
          <span>
            <strong>Shipped templates</strong>
            <small>Let the Queen see the ready-made worker roles. Off: she builds her own workers and reuses them.</small>
          </span>
        </label>
        {error && <p className="personality-error" role="alert">{error}</p>}
        <p className="muted text-xs">Applies from the Queen's next conversation. To make a new personality, ask the Queen.</p>
      </div>
    </details>
  );
};
