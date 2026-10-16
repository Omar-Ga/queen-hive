import { useEffect, useState } from 'react';
import type { AdapterMeta } from './store';

// Fallback when /v1/adapters is unreachable: mirrors the server registry.
// Everything else about an adapter comes from GET /v1/adapters.
export const FALLBACK_ADAPTERS: AdapterMeta[] = [
  { id: 'agy', label: 'AGY', cli: 'agy', origin: 'Google Antigravity CLI', defaultModel: 'gemini-3.8-flash-low', modelFormat: 'any', supportsEffort: false, effortLevels: [], defaultEffort: null, supportsVariant: false, modelPicker: 'list+custom' },
  { id: 'codex', label: 'Codex', cli: 'codex', origin: 'OpenAI CLI', defaultModel: 'gpt-6-luna', modelFormat: 'any', supportsEffort: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium', supportsVariant: false, modelPicker: 'list+custom' },
  { id: 'opencode', label: 'OpenCode', cli: 'opencode', origin: '', defaultModel: '', modelFormat: 'provider/model', supportsEffort: false, effortLevels: [], defaultEffort: null, supportsVariant: true, modelPicker: 'provider-search' },
  { id: 'claude', label: 'Claude Code', cli: 'claude', origin: 'Anthropic CLI', defaultModel: 'sonnet', modelFormat: 'any', supportsEffort: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: null, supportsVariant: false, modelPicker: 'list+custom' },
];

// One fetch per page load, shared by every component that shows adapters.
let loaded: AdapterMeta[] | null = null;
let pending: Promise<AdapterMeta[] | null> | null = null;

function loadAdapters(): Promise<AdapterMeta[] | null> {
  pending ||= fetch('/v1/adapters')
    .then((res) => (res.ok ? res.json() : null))
    .then((data) => {
      if (Array.isArray(data?.adapters) && data.adapters.length > 0) loaded = data.adapters;
      else pending = null;
      return loaded;
    })
    .catch(() => { pending = null; return null; });
  return pending;
}

export function useAdapters(): AdapterMeta[] {
  const [adapters, setAdapters] = useState<AdapterMeta[]>(loaded || FALLBACK_ADAPTERS);
  useEffect(() => {
    let live = true;
    void loadAdapters().then((list) => { if (live && list) setAdapters(list); });
    return () => { live = false; };
  }, []);
  return adapters;
}

export function findAdapter(adapters: AdapterMeta[], type: string): AdapterMeta | undefined {
  return adapters.find((a) => a.id === type) || FALLBACK_ADAPTERS.find((a) => a.id === type);
}

export function adapterLabel(adapters: AdapterMeta[], type: string): string {
  return findAdapter(adapters, type)?.label || type;
}

// Picker text: "Codex (OpenAI CLI)"; an unknown adapter shows its command.
export function adapterOptionLabel(adapter: AdapterMeta): string {
  const origin = adapter.origin ?? adapter.cli;
  return origin ? `${adapter.label} (${origin})` : adapter.label;
}

// Whether the adapter has a thinking level of either kind.
export function hasThinkingLevel(adapter: AdapterMeta | undefined): boolean {
  return Boolean(adapter?.supportsEffort || adapter?.supportsVariant);
}
