import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { FiChevronLeft, FiChevronRight, FiMaximize2, FiX } from 'react-icons/fi';
import { clampWidth, dragResult, LAYOUT_KEY, PANEL_LIMITS, readLayout, workspacePanels } from '../../state/panelLayout';

type PanelId = 'navigation' | 'workers' | 'inspector' | 'runs';
type Preference = { width: number; collapsed: boolean };
type PanelSizing = { width: number; maximum: number; overlay: boolean };
const LayoutContext = createContext<{
  preferences: Record<PanelId, Preference>;
  update: (id: PanelId, patch: Partial<Preference>) => void;
  reset: () => void;
}>(null!);

export function LayoutProvider({ children }: { children: React.ReactNode }) {
  const [preferences, setPreferences] = useState(() => {
    try { return readLayout(localStorage.getItem(LAYOUT_KEY)); } catch { return readLayout(null); }
  });
  useEffect(() => { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(preferences)); } catch { /* storage is optional */ } }, [preferences]);
  const update = (id: PanelId, patch: Partial<Preference>) => setPreferences((current: Record<PanelId, Preference>) => ({ ...current, [id]: { ...current[id], ...patch } }));
  return <LayoutContext.Provider value={{ preferences, update, reset: () => setPreferences(readLayout(null)) }}>{children}</LayoutContext.Provider>;
}
export const useLayout = () => useContext(LayoutContext);

export function useWorkspacePanels(ids: PanelId[]) {
  const { preferences } = useLayout();
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => { if (entry.contentRect.width > 0) setWidth(entry.contentRect.width); });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return { ref, width, sizing: workspacePanels(width, ids, preferences) as Record<PanelId, PanelSizing> };
}

export function ResizablePanel({ id, side = 'left', sizing, className = '', children, rail = false }: {
  id: PanelId; side?: 'left' | 'right'; sizing?: PanelSizing; className?: string; children: React.ReactNode; rail?: boolean;
}) {
  const { preferences, update } = useLayout();
  const preference = preferences[id];
  const limits = PANEL_LIMITS[id];
  const width = sizing?.width ?? preference.width;
  const maximum = sizing?.maximum ?? limits.max;
  const collapsed = preference.collapsed;
  const drag = useRef<{ x: number; width: number; raw: number; previous: Preference } | null>(null);
  const direction = side === 'left' ? 1 : -1;
  const label = id === 'navigation' ? 'navigation' : id === 'runs' ? 'run list' : id === 'workers' ? 'workers' : 'worker settings';
  const toggle = () => update(id, { collapsed: !collapsed });
  const finish = (cancel = false) => {
    if (!drag.current) return;
    const { raw, previous } = drag.current;
    const result = dragResult(id, raw, maximum);
    update(id, cancel ? previous : { collapsed: result.collapsed, width: result.collapsed ? previous.width : result.width });
    drag.current = null;
    document.body.classList.remove('resizing-panels');
  };
  useEffect(() => () => document.body.classList.remove('resizing-panels'), []);
  return <aside id={`panel-${id}`} aria-label={label}
    className={`resizable-panel ${className} panel-${side} ${sizing?.overlay && !rail ? 'panel-overlay' : ''} ${collapsed ? 'panel-collapsed' : ''}`}
    style={{ width: collapsed ? (rail ? 64 : 0) : width, display: collapsed && !rail ? 'none' : undefined }}>
    <button type="button" className="panel-collapse btn-icon-only" onClick={toggle}
      title={`${collapsed ? 'Expand' : 'Collapse'} ${label}`} aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${label}`} aria-expanded={!collapsed}>
      {side === 'left' ? (collapsed ? <FiChevronRight /> : <FiChevronLeft />) : <FiX />}
    </button>
    {children}
    <div role="separator" tabIndex={0} aria-label={`Resize ${label}`} aria-orientation="vertical"
      aria-controls={`panel-${id}`} aria-valuemin={0} aria-valuemax={maximum} aria-valuenow={collapsed ? 0 : Math.round(width)}
      aria-valuetext={collapsed ? 'Collapsed. Press Enter to expand.' : `${Math.round(width)} pixels. Arrow keys resize; Enter collapses.`}
      className="panel-resize-handle" title="Drag to resize or collapse · double-click to toggle"
      onDoubleClick={toggle}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, width: collapsed ? limits.min : width, raw: width, previous: preference };
        document.body.classList.add('resizing-panels');
      }}
      onPointerMove={(event) => {
        if (!drag.current) return;
        const raw = drag.current.width + (event.clientX - drag.current.x) * direction;
        drag.current.raw = raw;
        update(id, { width: clampWidth(id, raw, maximum), collapsed: false });
      }}
      onPointerUp={() => finish()}
      onPointerCancel={() => finish(true)}
      onLostPointerCapture={() => finish()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          update(id, { width: clampWidth(id, width + (event.key === 'ArrowRight' ? 16 : -16) * direction, maximum), collapsed: false });
        }
        if (event.key === 'Escape') finish(true);
      }}><span /></div>
  </aside>;
}

export function Tabs({ value, onChange, tabs, label, prefix }: {
  value: string; onChange: (value: any) => void; tabs: Array<{ id: string; label: string }>; label: string; prefix: string;
}) {
  return <div className="focus-tabs" role="tablist" aria-label={label}>
    {tabs.map((tab, index) => <button key={tab.id} id={`${prefix}-tab-${tab.id}`} type="button" role="tab"
      aria-selected={value === tab.id} aria-controls={`${prefix}-content`} tabIndex={value === tab.id ? 0 : -1}
      className={value === tab.id ? 'active' : ''} onClick={() => onChange(tab.id)}
      onKeyDown={(event) => {
        const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault(); onChange(tabs[next].id);
        document.getElementById(`${prefix}-tab-${tabs[next].id}`)?.focus();
      }}>{tab.label}</button>)}
  </div>;
}

export function Dialog({ title, onClose, children, className = '' }: { title: string; onClose: () => void; children: React.ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = ref.current;
    element?.showModal();
    return () => { element?.close(); queueMicrotask(() => previous?.focus()); };
  }, []);
  return <dialog ref={ref} className={`modal-card native-dialog ${className}`} aria-label={title}
    onCancel={(event) => { event.preventDefault(); closeRef.current(); }}
    onClick={(event) => { if (event.target === event.currentTarget) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose(); } }}>
    <div className="modal-header"><h2>{title}</h2><button type="button" className="btn-icon-only" aria-label={`Close ${title}`} onClick={onClose}><FiX /></button></div>
    <div className="modal-body">{children}</div>
  </dialog>;
}

export function ModalBackdrop({ children, onClick }: React.HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDialogElement>(null);
  const dismiss = useRef(onClick);
  dismiss.current = onClick;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const element = ref.current;
    const title = element?.querySelector('.modal-card[aria-label]')?.getAttribute('aria-label') || element?.querySelector('h2, h4')?.textContent || 'Dialog';
    element?.setAttribute('aria-label', title);
    element?.showModal();
    return () => { element?.close(); queueMicrotask(() => previous?.focus()); };
  }, []);
  return <dialog ref={ref} className="dialog-frame" onCancel={(event) => { event.preventDefault(); dismiss.current?.(event as any); }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) dismiss.current?.(event as any);
    }}>{children}</dialog>;
}

export function ExpandableTextarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [expanded, setExpanded] = useState(false);
  const title = String(props['aria-label'] || ref.current?.labels?.[0]?.textContent || 'Text editor');
  return <div className="expandable-textarea">
    <textarea {...props} ref={ref} />
    <button type="button" className="btn-link expand-text-button" onClick={() => setExpanded(true)}><FiMaximize2 /> Expand</button>
    {expanded && <Dialog title={title} className="large-dialog" onClose={() => setExpanded(false)}>
      <textarea aria-label={`Expanded ${title}`} className="expanded-textarea" value={props.value} onChange={props.onChange} maxLength={props.maxLength} />
      <p className="muted">Changes stay in your workflow draft. Save workflow to apply them.</p>
    </Dialog>}
  </div>;
}

export function InspectorFields({ children, afterRun = false }: { children: React.ReactNode; afterRun?: boolean }) {
  const [tab, setTab] = useState('general');
  const tabs = [{ id: 'general', label: 'General' }, { id: 'instructions', label: 'Instructions' },
    ...(!afterRun ? [{ id: 'context', label: 'Handoffs & Context' }] : []), { id: 'skills', label: 'Skills' }];
  const fields = React.Children.toArray(children);
  return <>
    <Tabs value={tab} onChange={setTab} tabs={tabs} label="Worker configuration" prefix="inspector" />
    <div id="inspector-content" role="tabpanel" aria-labelledby={`inspector-tab-${tab}`} className="inspector-content">
      {tabs.map((section) => <div className="inspector-section" key={section.id} hidden={section.id !== tab}>
        {fields.filter((child) => React.isValidElement<{ 'data-section'?: string }>(child) && (child.props['data-section'] || 'general') === section.id)}
      </div>)}
    </div>
  </>;
}
