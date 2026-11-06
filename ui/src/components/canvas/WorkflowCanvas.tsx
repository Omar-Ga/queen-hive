import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addEdge,
  BaseEdge,
  EdgeLabelRenderer,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type ReactFlowInstance,
} from '@xyflow/react';
import { FiAlertCircle, FiChevronDown, FiMoreHorizontal, FiSidebar, FiCheck, FiCopy, FiClock, FiCpu, FiEdit2, FiFileText, FiFolder, FiPlus, FiSave, FiStar, FiTrash2, FiX } from 'react-icons/fi';
import { WorkerNode } from './WorkerNode';
import { BeforeRunEditor } from './BeforeRunEditor';
import { FALLBACK_ADAPTERS, adapterLabel, adapterOptionLabel, useAdapters } from '../../state/adapters';
import { LibraryDialog, type CatalogWorker, type CatalogWorkflowDraft } from './LibraryDialog';
import { ExpandableTextarea, InspectorFields, ModalBackdrop, ResizablePanel, Tabs, useLayout, useWorkspacePanels } from '../layout/Workspace';
import type { AdapterMeta, AfterRunWorkerConfig, Job, WarehouseSkill, WorkflowEdge, WorkerNodeConfig, WorkerNodeData, WorkflowDef, WorkflowMode } from '../../state/store';
import { draftSignature, isJobForWorkflow, isWorkflowDirty, toDraftEdge, forwardChainIds, validateLoopAndContext } from '../../state/workflowTabs';

const nodeTypes = { workerNode: WorkerNode };

const RepairLoopEdge = ({ id, sourceX, sourceY, targetX, targetY, data }: EdgeProps) => {
  const offset = Math.max(100, Math.abs(sourceX - targetX) * 0.35);
  const path = `M ${sourceX},${sourceY} C ${sourceX + offset},${sourceY - 120} ${targetX - offset},${targetY - 120} ${targetX},${targetY}`;
  const x = (sourceX + targetX) / 2;
  const y = (sourceY + targetY) / 2 - 90;
  return <><BaseEdge id={id} path={path} style={{ stroke: 'var(--accent, #a78bfa)', strokeWidth: 2, strokeDasharray: '6 4' }} />
    <EdgeLabelRenderer><button type="button" className="repair-loop-button nodrag nopan"
      style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
      aria-label="Configure repair loop" title="Configure repair loop"
      onClick={() => (data?.onConfigure as (() => void))?.()}>+</button></EdgeLabelRenderer></>;
};
const edgeTypes = { repairLoop: RepairLoopEdge };
const persistentEdges = (edges: Edge[]): WorkflowEdge[] => edges.map(toDraftEdge);
const savedMode = (mode: unknown): WorkflowMode => (mode === 'room' || mode === 'talkback' || mode === 'led' || mode === 'led-direct' ? mode : 'chain');


interface WorkflowCanvasProps {
  workflow: WorkflowDef | null;
  workflows: WorkflowDef[];
  defaultWorkflowId: string | null;
  activeJobData: Job | null;
  onSaveWorkflow: (workflow: WorkflowDef) => Promise<WorkflowDef>;
  onCreateWorkflow: (draft?: CatalogWorkflowDraft | null) => Promise<WorkflowDef>;
  onRenameWorkflow: (id: string, name: string, expectedVersion: number) => Promise<WorkflowDef>;
  onDeleteWorkflow: (id: string) => Promise<void>;
  onSetDefaultWorkflow: (id: string) => Promise<void>;
  onSelectWorkflow: (id: string) => void;
  onSelectTab: (tab: 'canvas' | 'runs') => void;
}

type PendingTabAction =
  | { type: 'switch'; targetId: string }
  | { type: 'create'; draft: CatalogWorkflowDraft | null }
  | { type: 'delete'; targetId: string }
  | null;

const defaultNewInstructions = `Inspect the project directory and verify all referenced files.
Carry out the requested instructions from the work order and predecessor handoff.
Report what you verified or changed in result, and provide clear handoff guidance for the next worker.`;

const defaultEndingPrompt = `When you have completed your work, run this command in your terminal to hand off to the next worker:
queenctl handoff "<concise summary of findings, verified paths, and instructions for the next worker>"`;

function validateChain(currentNodes: Node<WorkerNodeData>[], currentEdges: Edge[], adapters: AdapterMeta[] = FALLBACK_ADAPTERS) {
  const allEdges = currentEdges;
  currentEdges = currentEdges.filter((edge) => (edge as Edge & WorkflowEdge).kind !== 'loop');
  if (currentNodes.length === 0) {
    if (currentEdges.length > 0) return 'Cannot have connections with no workers.';
    return null; // blank canvas can be saved
  }

  const nodeIds = new Set(currentNodes.map((n) => n.id));

  for (const node of currentNodes) {
    if (!node.data.name?.trim()) return 'Every worker must have a name.';
    const meta = adapters.find((a) => a.id === node.data.type);
    if (!meta) return `Worker '${node.data.name}' has invalid CLI type '${node.data.type}'. Must be ${adapters.map((a) => a.id).join(', ')}.`;
    if (node.data.model?.trim() && meta.modelFormat === 'provider/model' && !/^[^/]+\/.+$/.test(node.data.model.trim())) return `Worker '${node.data.name}' must use an OpenCode model ID in provider/model format.`;
    if (node.data.effort?.trim() && !meta.supportsEffort) return `Worker '${node.data.name}' uses the ${meta.label} adapter, which does not support a thinking level (effort). Remove effort or switch to an adapter that has one.`;
    if (node.data.variant?.trim() && !meta.supportsVariant) return `Worker '${node.data.name}' uses the ${meta.label} adapter, which does not support an OpenCode variant. Remove variant or switch to the OpenCode adapter.`;
    if (!node.data.instructions?.trim()) return `Worker '${node.data.name}' must have instructions.`;
  }

  if (currentNodes.length === 1) {
    if (currentEdges.length > 0) return 'A single worker cannot have connections.';
    return validateLoopAndContext(currentNodes, allEdges);
  }

  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const adjacency = new Map<string, string>();

  for (const id of nodeIds) {
    inDegree.set(id, 0);
    outDegree.set(id, 0);
  }

  for (const edge of currentEdges) {
    if (!nodeIds.has(edge.source) || !nodeIds.has(edge.target)) {
      return 'Connection points to a non-existent worker.';
    }
    if (edge.source === edge.target) {
      return 'A worker cannot connect to itself (cycles are not allowed).';
    }
    if ((outDegree.get(edge.source) || 0) >= 1) {
      const sourceName = currentNodes.find((n) => n.id === edge.source)?.data.name || edge.source;
      return `Worker '${sourceName}' has multiple outputs (branching is not allowed).`;
    }
    if ((inDegree.get(edge.target) || 0) >= 1) {
      const targetName = currentNodes.find((n) => n.id === edge.target)?.data.name || edge.target;
      return `Worker '${targetName}' has multiple inputs (joining is not allowed).`;
    }
    outDegree.set(edge.source, (outDegree.get(edge.source) || 0) + 1);
    inDegree.set(edge.target, (inDegree.get(edge.target) || 0) + 1);
    adjacency.set(edge.source, edge.target);
  }

  const startNodes = currentNodes.filter((n) => (inDegree.get(n.id) || 0) === 0);
  if (startNodes.length === 0) {
    return 'Workflow contains a cycle and has no start worker.';
  }
  if (startNodes.length > 1) {
    return 'Workflow contains disconnected workers. All workers must be connected in a single linear sequence.';
  }

  let visitedCount = 0;
  const visited = new Set<string>();
  let currentId: string | undefined = startNodes[0].id;

  while (currentId) {
    if (visited.has(currentId)) {
      return 'Workflow contains a cycle.';
    }
    visited.add(currentId);
    visitedCount += 1;
    currentId = adjacency.get(currentId);
  }

  if (visitedCount !== currentNodes.length) {
    return 'Workflow contains disconnected workers. All workers must form a single linear sequence.';
  }

  return validateLoopAndContext(currentNodes, allEdges);
}

export const WorkflowCanvas: React.FC<WorkflowCanvasProps> = ({
  workflow,
  workflows,
  defaultWorkflowId,
  activeJobData,
  onSaveWorkflow,
  onCreateWorkflow,
  onRenameWorkflow,
  onDeleteWorkflow,
  onSetDefaultWorkflow,
  onSelectWorkflow,
}) => {
  const { preferences, update: updatePanel } = useLayout();
  const { ref: layoutRef, width: workspaceWidth, sizing } = useWorkspacePanels(['workers', 'inspector']);
  const [flow, setFlow] = useState<ReactFlowInstance | null>(null);

  const [workerListTab, setWorkerListTab] = useState('chain');
  const [workflowSearch, setWorkflowSearch] = useState('');
  const workflowPickerRef = useRef<HTMLDetailsElement>(null);
  const actionsRef = useRef<HTMLDetailsElement>(null);
  const [nodes, setNodes, onNodesChange] = useNodesState([] as Node<WorkerNodeData>[]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([] as Edge[]);
  useEffect(() => {
    if (!flow) return;
    const timer = window.setTimeout(() => void flow.fitView({ padding: .08, maxZoom: 1 }), 160);
    return () => window.clearTimeout(timer);
  }, [flow, workflow?.id, nodes.length, workspaceWidth, sizing.workers.width, sizing.inspector.width, sizing.inspector.overlay, sizing.workers.overlay, preferences.workers.collapsed, preferences.inspector.collapsed]);
  const [workflowName, setWorkflowName] = useState('Workflow');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [beforeRun, setBeforeRun] = useState<WorkerNodeConfig | null>(null);
  // chain: workers run in order with handoffs; room: workers talk to each other through Queen.
  const [mode, setMode] = useState<WorkflowMode>('chain');
  const [baselineMode, setBaselineMode] = useState<WorkflowMode>('chain');
  const [afterRun, setAfterRun] = useState<AfterRunWorkerConfig[]>([]);
  // Current lists for callbacks that pick a free worker ID.
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const beforeRunRef = useRef(beforeRun);
  beforeRunRef.current = beforeRun;
  const afterRunRef = useRef(afterRun);
  afterRunRef.current = afterRun;
  const edgesRef = useRef(edges);
  edgesRef.current = edges;
  const [selectedAfterRunId, setSelectedAfterRunId] = useState<string | null>(null);
  const [afterRunCustomVariant, setAfterRunCustomVariant] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Slice-07 tab state: dirty baseline, pending guarded action, modals.
  const [baselineKey, setBaselineKey] = useState<string | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingTabAction>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [workflowActionError, setWorkflowActionError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingWorkflow, setRenamingWorkflow] = useState<{ id: string; name: string } | null>(null);
  const [renameWorkflowInput, setRenameWorkflowInput] = useState('');
  const loadedWorkflowIdRef = useRef<string | null>(null);
  const loadedVersionRef = useRef(1);
  const [saveConflict, setSaveConflict] = useState(false);
  const [selectedLoopId, setSelectedLoopId] = useState<string | null>(null);
  const [loopChecksText, setLoopChecksText] = useState('[]');
  const [loopEditorError, setLoopEditorError] = useState<string | null>(null);
  const [promptPreview, setPromptPreview] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const previewRequestRef = useRef(0);
  useEffect(() => { previewRequestRef.current++; setPromptPreview(null); setPreviewLoading(false); }, [selectedId, workerListTab]);
  const loopDialogRef = useRef<HTMLElement>(null);
  const draftRef = useRef<{ name: string; nodes: Node<WorkerNodeData>[]; edges: Edge[]; afterRun: AfterRunWorkerConfig[]; beforeRun: WorkerNodeConfig | null; mode: WorkflowMode }>({ beforeRun: null, name: '', nodes: [], edges: [], afterRun: [], mode: 'chain' });
  draftRef.current = { name: workflowName, nodes, edges, afterRun, beforeRun, mode };

  // Live status belongs to exactly one tab: a job animates only the workflow
  // whose frozen workflow_id matches (legacy jobs without one animate the
  // default tab), so identically named workers elsewhere stay idle.
  const gatedJobData = useMemo(() => {
    if (!activeJobData || !workflow) return null;
    return isJobForWorkflow(activeJobData, workflow.id, workflow.id === defaultWorkflowId)
      ? activeJobData
      : null;
  }, [activeJobData, workflow, defaultWorkflowId]);

  const draftKey = useMemo(
    () => draftSignature(workflowName, nodes, edges, afterRun, beforeRun),
    [workflowName, nodes, edges, afterRun, beforeRun]
  );
  const isDirty = baselineKey !== null && (draftKey !== baselineKey || mode !== baselineMode);
  const isDefaultTab = !!workflow && workflow.id === defaultWorkflowId;
  const canDeleteTab = workflows.length > 1 && !isDefaultTab;

  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    nodeId: string;
  } | null>(null);
  const [renamingNode, setRenamingNode] = useState<{ id: string; name: string } | null>(null);
  const [renameInput, setRenameInput] = useState('');
  const [transcriptNode, setTranscriptNode] = useState<WorkerNodeConfig | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);

  const removeWorker = useCallback((id: string) => {
    setNodes((curr) => curr.filter((n) => n.id !== id));
    setEdges((curr) => curr.filter((e) => e.source !== id && e.target !== id));
    setSelectedId((curr) => (curr === id ? null : curr));
    setContextMenu(null);
    setErrorMessage(null);
  }, [setNodes, setEdges, setSelectedId]);

  const startRename = useCallback((nodeId: string) => {
    setNodes((curr) => {
      const target = curr.find((n) => n.id === nodeId);
      if (target) {
        setRenamingNode({ id: nodeId, name: target.data.name });
        setRenameInput(target.data.name);
      }
      return curr;
    });
    setContextMenu(null);
    setSelectedId(nodeId);
  }, [setNodes, setSelectedId]);

  const handleRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingNode) return;
    const trimmed = renameInput.trim();
    if (trimmed) {
      setNodes((curr) =>
        curr.map((node) =>
          node.id === renamingNode.id
            ? { ...node, data: { ...node.data, name: trimmed } }
            : node
        )
      );
    }
    setRenamingNode(null);
  };

  const duplicateWorker = useCallback((id: string) => {
    setNodes((curr) => {
      const source = curr.find((n) => n.id === id);
      if (!source) return curr;
      const newId = `worker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const newNode: Node<WorkerNodeData> = {
        id: newId,
        type: 'workerNode',
        position: { x: source.position.x + 40, y: source.position.y + 40 },
        data: {
          ...source.data,
          id: newId,
          name: `${source.data.name} (copy)`,
          status: 'idle',
          result: undefined,
          handoff: undefined,
          error: undefined,
          onDelete: removeWorker,
          onRename: startRename,
          onSelect: (nodeId) => { setWorkerListTab('chain'); setSelectedId(nodeId); setSelectedAfterRunId(null); updatePanel('inspector', { collapsed: false }); },
        },
      };
      setSelectedId(newId);
      setSelectedAfterRunId(null);
      return [...curr, newNode];
    });
    setContextMenu(null);
    setErrorMessage(null);
  }, [removeWorker, startRename, setNodes, setSelectedId]);

  const handleNodeContextMenu = useCallback(
    (event: React.MouseEvent, nodeId: string) => {
      event.preventDefault();
      event.stopPropagation();
      const menuWidth = 180;
      const menuHeight = 150;
      const x = Math.min(event.clientX, window.innerWidth - menuWidth - 10);
      const y = Math.min(event.clientY, window.innerHeight - menuHeight - 10);
      setContextMenu({
        x: Math.max(10, x),
        y: Math.max(10, y),
        nodeId,
      });
      setSelectedId(nodeId);
      setSelectedAfterRunId(null);
    },
    [setSelectedId]
  );

  const handleNodesDelete = useCallback(
    (deletedNodes: Node[]) => {
      const deletedIds = new Set(deletedNodes.map((n) => n.id));
      setEdges((curr) => curr.filter((e) => !deletedIds.has(e.source) && !deletedIds.has(e.target)));
      setSelectedId((curr) => (curr && deletedIds.has(curr) ? null : curr));
      setErrorMessage(null);
    },
    [setEdges, setSelectedId]
  );

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as HTMLElement)) {
        setContextMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setContextMenu(null);
        setRenamingNode(null);
      }
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const [warehouseSkills, setWarehouseSkills] = useState<WarehouseSkill[]>([]);
  const [importPath, setImportPath] = useState('');
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [showImportForm, setShowImportForm] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  interface ModelOption { id: string; label: string; provider?: string; default_effort?: string; efforts?: string[]; variants?: string[] }
  type ModelCatalog = Record<string, ModelOption[]>;
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog>({ agy: [], codex: [], opencode: [], claude: [] });
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [opencodeProvider, setOpencodeProvider] = useState('');
  const [opencodeSearch, setOpencodeSearch] = useState('');
  const [opencodeCustomVariant, setOpencodeCustomVariant] = useState(false);
  const adapterCatalog = useAdapters();

  const fetchModels = useCallback(async (refresh = false) => {
    setModelsLoading(true);
    setModelsError(null);
    try {
      const res = await fetch(`/v1/models${refresh ? '?refresh=1' : ''}`);
      if (!res.ok) throw new Error('Could not list models.');
      const data = await res.json();
      // Key the catalog by whatever the service returns (plus the adapter
      // registry IDs), so a newly registered runtime shows its own models
      // and discovery errors instead of falling back to another adapter.
      const next: ModelCatalog = {};
      for (const [key, value] of Object.entries(data)) {
        if (key === 'cached_at' || key === 'errors') continue;
        if (Array.isArray(value)) next[key] = value as ModelOption[];
      }
      for (const meta of adapterCatalog) {
        if (!Array.isArray(next[meta.id])) next[meta.id] = [];
      }
      setModelCatalog(next);
      const errs = data.errors && typeof data.errors === 'object' ? Object.values(data.errors).filter(Boolean) : [];
      if (errs.length > 0) setModelsError(errs.join(' '));
    } catch (err) {
      setModelsError(err instanceof Error ? err.message : String(err));
    } finally {
      setModelsLoading(false);
    }
  }, [adapterCatalog]);

  useEffect(() => {
    void fetchModels();
  }, [fetchModels]);

  const fetchWarehouseSkills = useCallback(async () => {
    try {
      const res = await fetch('/v1/warehouse/skills');
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.skills)) setWarehouseSkills(data.skills);
    } catch {}
  }, []);

  useEffect(() => {
    void fetchWarehouseSkills();
  }, [fetchWarehouseSkills]);

  const doImportPath = useCallback(async (targetPath: string) => {
    setImporting(true);
    setImportError(null);
    try {
      const res = await fetch('/v1/warehouse/skills/import', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: targetPath.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to import skill.');
      setImportPath('');
      setShowImportForm(false);
      await fetchWarehouseSkills();
      if (workerListTab === 'before' && data.skill?.id) {
        const skillId = data.skill.id as string;
        setBeforeRun(current => current && !(current.skills || []).includes(skillId) ? { ...current, skills: [...(current.skills || []), skillId] } : current);
      } else if (selectedId && data.skill?.id) {
        setNodes((curr) =>
          curr.map((node) => {
            if (node.id !== selectedId) return node;
            const currentSkills = node.data.skills || [];
            if (currentSkills.includes(data.skill.id)) return node;
            return {
              ...node,
              data: {
                ...node.data,
                skills: [...currentSkills, data.skill.id],
              },
            };
          })
        );
      } else if (selectedAfterRunId && data.skill?.id) {
        const assignId = selectedAfterRunId;
        const skillId = data.skill.id as string;
        setAfterRun((curr) =>
          curr.map((entry) => {
            if (entry.id !== assignId) return entry;
            const currentSkills = entry.skills || [];
            if (currentSkills.includes(skillId)) return entry;
            return { ...entry, skills: [...currentSkills, skillId] };
          })
        );
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }, [fetchWarehouseSkills, selectedId, selectedAfterRunId, setNodes, workerListTab]);

  const handlePickFromFileManager = useCallback(async () => {
    setImporting(true);
    setImportError(null);
    try {
      const res = await fetch('/v1/warehouse/skills/pick', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        // Fallback to browser file manager dialog
        fileInputRef.current?.click();
        return;
      }
      if (data.cancelled) {
        return;
      }
      if (data.path) {
        setImportPath(data.path);
        await doImportPath(data.path);
      }
    } catch {
      fileInputRef.current?.click();
    } finally {
      setImporting(false);
    }
  }, [doImportPath]);

  const handleBrowserFolderUpload = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    setImporting(true);
    setImportError(null);
    try {
      const payloadFiles: Array<{ path: string; content: string; isBase64: boolean }> = [];
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let j = 0; j < bytes.byteLength; j++) {
          binary += String.fromCharCode(bytes[j]);
        }
        const base64 = btoa(binary);
        const relPath = file.webkitRelativePath || file.name;
        payloadFiles.push({
          path: relPath,
          content: base64,
          isBase64: true,
        });
      }

      const res = await fetch('/v1/warehouse/skills/upload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: payloadFiles }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to import skill.');
      setImportPath('');
      setShowImportForm(false);
      await fetchWarehouseSkills();
      if (workerListTab === 'before' && data.skill?.id) {
        const skillId = data.skill.id as string;
        setBeforeRun(current => current && !(current.skills || []).includes(skillId) ? { ...current, skills: [...(current.skills || []), skillId] } : current);
      } else if (selectedId && data.skill?.id) {
        setNodes((curr) =>
          curr.map((node) => {
            if (node.id !== selectedId) return node;
            const currentSkills = node.data.skills || [];
            if (currentSkills.includes(data.skill.id)) return node;
            return {
              ...node,
              data: {
                ...node.data,
                skills: [...currentSkills, data.skill.id],
              },
            };
          })
        );
      } else if (selectedAfterRunId && data.skill?.id) {
        const assignId = selectedAfterRunId;
        const skillId = data.skill.id as string;
        setAfterRun((curr) =>
          curr.map((entry) => {
            if (entry.id !== assignId) return entry;
            const currentSkills = entry.skills || [];
            if (currentSkills.includes(skillId)) return entry;
            return { ...entry, skills: [...currentSkills, skillId] };
          })
        );
      }
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [fetchWarehouseSkills, selectedId, selectedAfterRunId, setNodes, workerListTab]);

  const handleImportSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!importPath.trim()) {
      await handlePickFromFileManager();
      return;
    }
    await doImportPath(importPath.trim());
  };

  const validationError = useMemo(() => {
    const chainErr = validateChain(nodes, edges, adapterCatalog);
    if (chainErr) return chainErr;
    const chainIds = new Set(nodes.map((n) => n.id));
    if (beforeRun) {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(beforeRun.id)) return 'Before-run agent has an invalid ID.';
      if (chainIds.has(beforeRun.id) || afterRun.some(w => w.id === beforeRun.id)) return 'Before-run agent ID collides with another worker.';
      if (!beforeRun.name.trim()) return 'Before-run agent must have a name.';
      if (!beforeRun.instructions.trim()) return 'Before-run agent must have instructions.';
    }
    const seenAfter = new Set<string>();
    for (const w of afterRun) {
      if (!w.id || !/^[a-zA-Z0-9_-]{1,100}$/.test(w.id)) return `After-run worker '${w.name || w.id}' has an invalid ID.`;
      if (seenAfter.has(w.id)) return `Duplicate after-run worker ID: ${w.id}`;
      seenAfter.add(w.id);
      if (chainIds.has(w.id)) return `After-run worker ID '${w.id}' collides with a main-chain worker. IDs must be disjoint.`;
      if (!w.name?.trim()) return 'Every after-run worker must have a name.';
      const afterMeta = adapterCatalog.find((a) => a.id === w.type);
      if (!afterMeta) return `After-run worker '${w.name}' has invalid CLI type '${w.type}'. Must be ${adapterCatalog.map((a) => a.id).join(', ')}.`;
      if (w.model?.trim() && afterMeta.modelFormat === 'provider/model' && !/^[^/]+\/.+$/.test(w.model.trim())) return `After-run worker '${w.name}' must use an OpenCode model ID in provider/model format.`;
      if (w.effort?.trim() && !afterMeta.supportsEffort) return `After-run worker '${w.name}' uses the ${afterMeta.label} adapter, which does not support a thinking level (effort). Remove effort or switch to an adapter that has one.`;
      if (w.variant?.trim() && !afterMeta.supportsVariant) return `After-run worker '${w.name}' uses the ${afterMeta.label} adapter, which does not support an OpenCode variant. Remove variant or switch to the OpenCode adapter.`;
      if (!w.instructions?.trim()) return `After-run worker '${w.name}' must have instructions.`;
      if (!Number.isInteger(w.interval) || w.interval < 1 || w.interval > 1000000) return `After-run worker '${w.name}' interval must be a positive integer 1-1000000.`;
    }
    return null;
  }, [nodes, edges, adapterCatalog, afterRun, beforeRun]);

  const activeError = errorMessage || validationError;

  useEffect(() => {
    setSaveMessage(null);
    setErrorMessage(null);
  }, [nodes, edges, workflowName, afterRun, beforeRun]);

  // Rebuild the canvas from a saved workflow definition with idle status.
  // Server state is authoritative here; run overlays are applied separately
  // by the gated status effect below.
  const loadWorkflowIntoCanvas = useCallback((saved: WorkflowDef) => {
    loadedWorkflowIdRef.current = saved.id;
    loadedVersionRef.current = saved.version || 1;
    setSaveConflict(false);
    setSelectedLoopId(null);
    setPromptPreview(null);
    setWorkflowName(saved.name || 'Workflow');
    setMode(savedMode(saved.mode));
    setBaselineMode(savedMode(saved.mode));
    setBeforeRun(saved.before_run || null);
    setAfterRun(Array.isArray((saved as WorkflowDef).after_run) ? ((saved as WorkflowDef).after_run as AfterRunWorkerConfig[]).map((w) => ({
      id: w.id,
      name: w.name,
      type: w.type || 'agy',
      model: w.model || '',
      effort: (w.type || 'agy') !== 'agy' && typeof w.effort === 'string' ? w.effort : '',
      variant: typeof w.variant === 'string' ? w.variant : '',
      instructions: w.instructions || defaultNewInstructions,
      ending_prompt: w.ending_prompt ?? defaultEndingPrompt,
      handoff_prompt: w.handoff_prompt ?? '',
      handoff_enabled: w.handoff_enabled !== false,
      skills: Array.isArray(w.skills) ? w.skills : [],
      interval: Number.isInteger((w as AfterRunWorkerConfig).interval) ? (w as AfterRunWorkerConfig).interval : 1,
    })) : []);
    const loadedNodes: Node<WorkerNodeData>[] = (saved.nodes || []).map((node, idx) => {
      const effectiveType = node.type || 'agy';
      return {
        id: node.id,
        type: 'workerNode',
        position: node.position || { x: 180 + idx * 280, y: 140 },
        data: {
          id: node.id,
          name: node.name || `Worker ${idx + 1}`,
          type: node.type || 'agy',
          // An empty model is a draft: the user picks one before running.
          model: node.model || '',
          effort: effectiveType !== 'agy' && typeof node.effort === 'string' ? node.effort : '',
          variant: typeof node.variant === 'string' ? node.variant : '',
          instructions: node.instructions || defaultNewInstructions,
          ending_prompt: node.ending_prompt !== undefined ? node.ending_prompt : defaultEndingPrompt,
          handoff_prompt: node.handoff_prompt ?? '',
          handoff_enabled: node.handoff_enabled !== false,
          context_sources: node.context_sources || [],
          skills: Array.isArray(node.skills) ? node.skills : [],
          status: 'idle',
          result: undefined,
          handoff: undefined,
          error: undefined,
          onDelete: removeWorker,
          onRename: startRename,
          onSelect: (nodeId) => { setWorkerListTab('chain'); setSelectedId(nodeId); setSelectedAfterRunId(null); updatePanel('inspector', { collapsed: false }); },
        },
      };
    });
    const loadedEdges = (saved.edges || []).map((e) => ({
      ...e,
      id: e.id || `${e.source}-${e.target}`,
      source: e.source,
      target: e.target,
    }));
    setNodes(loadedNodes);
    setEdges(loadedEdges);
    const loadedAfter = Array.isArray((saved as WorkflowDef).after_run) ? ((saved as WorkflowDef).after_run as AfterRunWorkerConfig[]) : [];
    setBaselineKey(draftSignature(saved.name || 'Workflow', loadedNodes, loadedEdges, loadedAfter, saved.before_run || null));
    setSelectedAfterRunId(null);
    if (loadedNodes.length > 0) {
      setSelectedId((current) => (loadedNodes.some((n) => n.id === current) ? current : loadedNodes[0].id));
    } else {
      setSelectedId(null);
    }
  }, [adapterCatalog, setNodes, setEdges, removeWorker, startRename]);

  // Adopt the selected tab's saved state without ever clobbering unsaved
  // edits: a full reload happens only on tab switch. Otherwise, when the
  // draft already matches the server definition (e.g. the echo of our own
  // save/rename), refresh the baseline so the dirty marker clears.
  useEffect(() => {
    if (!workflow) return;
    if (loadedWorkflowIdRef.current === workflow.id) {
      const draft = draftRef.current;
      if (!isWorkflowDirty(workflow, draft.name, draft.nodes, draft.edges, draft.afterRun, draft.beforeRun) && draft.mode === savedMode(workflow.mode)) {
        setBaselineMode(draft.mode);
        const key = draftSignature(draft.name, draft.nodes, draft.edges, draft.afterRun, draft.beforeRun);
        setBaselineKey((current) => (current === key ? current : key));
        loadedVersionRef.current = workflow.version || 1;
      }
      return;
    }
    loadWorkflowIntoCanvas(workflow);
  }, [workflow, loadWorkflowIntoCanvas]);

  // Keep node status and outputs updated, but only for jobs that belong to
  // this tab. When the selected job targets another workflow, reset overlays
  // to idle instead of animating foreign run state here.
  useEffect(() => {
    if (!gatedJobData) {
      setNodes((current) => {
        if (!current.some((node) => node.data.status !== 'idle' || node.data.result || node.data.handoff || node.data.error)) {
          return current;
        }
        return current.map((node) => ({
          ...node,
          data: { ...node.data, status: 'idle' as const, result: undefined, handoff: undefined, error: undefined },
        }));
      });
      return;
    }
    const job = gatedJobData;
    setNodes((current) =>
      current.map((node) => {
        const run = job.node_runs?.find((entry) => entry.id === node.id);
        if (!run) return node;
        return {
          ...node,
          data: {
            ...node.data,
            status: run.status || 'idle',
            result: run.result,
            handoff: run.handoff,
            error: run.error,
          },
        };
      })
    );
  }, [gatedJobData, setNodes]);

  const addWorker = useCallback((from?: CatalogWorker) => {
    const taken = new Set([...nodesRef.current.map((node) => node.id), ...afterRunRef.current.map((worker) => worker.id), ...(beforeRunRef.current ? [beforeRunRef.current.id] : [])]);
    let id = from ? from.id : `worker-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    for (let n = 2; taken.has(id); n += 1) id = `${from?.id}-${n}`;
    // A new worker joins the end of a well-formed chain; otherwise the user connects it.
    const chainEnd = forwardChainIds(nodesRef.current, edgesRef.current).at(-1);
    if (chainEnd) setEdges((current) => addEdge({ source: chainEnd, target: id, sourceHandle: 'output', targetHandle: 'input' }, current));
    setNodes((curr) => {
      const lastNode = curr[curr.length - 1];
      const x = lastNode ? lastNode.position.x + 280 : 180;
      const y = lastNode ? lastNode.position.y : 140;
      const newNode: Node<WorkerNodeData> = {
        id,
        type: 'workerNode',
        position: { x, y },
        data: {
          id,
          name: from?.name || `Worker ${curr.length + 1}`,
          type: from?.type || 'agy',
          model: from ? from.model : 'gemini-3.8-flash-low',
          effort: from?.effort || '',
          variant: from?.variant || '',
          instructions: from?.instructions || defaultNewInstructions,
          ending_prompt: from ? from.ending_prompt : defaultEndingPrompt,
          handoff_prompt: from?.handoff_prompt || '',
          handoff_enabled: true,
          skills: [],
          status: 'idle',
          onDelete: removeWorker,
          onRename: startRename,
          onSelect: (nodeId) => { setWorkerListTab('chain'); setSelectedId(nodeId); setSelectedAfterRunId(null); updatePanel('inspector', { collapsed: false }); },
        },
      };
      return [...curr, newNode];
    });
    setSelectedId(id);
    setSelectedAfterRunId(null);
    setErrorMessage(null);
  }, [removeWorker, startRename, setNodes, setSelectedId]);

  const updateSelectedNode = (patch: Partial<WorkerNodeData>) => {
    if (!selectedId) return;
    setNodes((curr) =>
      curr.map((node) => {
        if (node.id !== selectedId) return node;
        return {
          ...node,
          data: {
            ...node.data,
            ...patch,
          },
        };
      })
    );
  };

  const save = async (): Promise<boolean> => {
    setSaving(true);
    setSaveMessage(null);
    setErrorMessage(null);

    const validationErr = ((mode === 'room' || mode === 'led' || mode === 'led-direct') && edges.some((edge) => (edge as Edge & WorkflowEdge).kind === 'loop') && 'A team room has no repair loop. Remove the loop connection or switch to chain mode.')
      || (edges.some((edge) => (edge as Edge & WorkflowEdge).kind === 'loop') && loopEditorError) || validateChain(nodes, edges, adapterCatalog);
    if (validationErr) {
      setErrorMessage(validationErr);
      setSaving(false);
      return false;
    }
    {
      const chainIds = new Set(nodes.map((n) => n.id));
      const beforeRunError = !beforeRun ? null
        : !/^[a-zA-Z0-9_-]{1,100}$/.test(beforeRun.id) ? 'Before-run agent has an invalid ID.'
        : chainIds.has(beforeRun.id) || afterRun.some((w) => w.id === beforeRun.id) ? 'Before-run agent ID collides with another worker.'
        : !beforeRun.name.trim() ? 'Before-run agent must have a name.'
        : !beforeRun.instructions.trim() ? 'Before-run agent must have instructions.'
        : null;
      if (beforeRunError) {
        setErrorMessage(beforeRunError);
        setSaving(false);
        return false;
      }
      const seenAfter = new Set<string>();
      for (const w of afterRun) {
        if (seenAfter.has(w.id)) {
          setErrorMessage(`Duplicate after-run worker ID: ${w.id}`);
          setSaving(false);
          return false;
        }
        seenAfter.add(w.id);
        if (chainIds.has(w.id)) {
          setErrorMessage(`After-run worker ID '${w.id}' collides with a main-chain worker. IDs must be disjoint.`);
          setSaving(false);
          return false;
        }
        if (!Number.isInteger(w.interval) || w.interval < 1) {
          setErrorMessage(`After-run worker '${w.name}' interval must be a positive integer.`);
          setSaving(false);
          return false;
        }
        {
          const meta = adapterCatalog.find((a) => a.id === w.type);
          if (!meta) {
            setErrorMessage(`After-run worker '${w.name}' has invalid CLI type '${w.type}'.`);
            setSaving(false);
            return false;
          }
          if ((w.effort || '').trim() && !meta.supportsEffort) {
            setErrorMessage(`After-run worker '${w.name}' uses the ${meta.label} adapter, which does not support a thinking level (effort).`);
            setSaving(false);
            return false;
          }
          if ((w.variant || '').trim() && !meta.supportsVariant) {
            setErrorMessage(`After-run worker '${w.name}' uses the ${meta.label} adapter, which does not support an OpenCode variant.`);
            setSaving(false);
            return false;
          }
        }
      }
    }

    try {
      // Send effort/variant as entered: unsupported combinations are rejected
      // by the service with an actionable message, never silently stripped.
      const savedNodes: WorkerNodeConfig[] = nodes.map((n) => ({
        id: n.id,
        name: n.data.name.trim(),
        type: n.data.type,
        model: (n.data.model || '').trim(),
        effort: (n.data.effort || '').trim().toLowerCase(),
        variant: (n.data.variant || '').trim(),
        instructions: n.data.instructions.trim(),
        ending_prompt: (n.data.ending_prompt || '').trim(),
        handoff_prompt: (n.data.handoff_prompt || '').trim(),
        handoff_enabled: n.data.handoff_enabled !== false,
        context_sources: n.data.context_sources || [],
        skills: Array.isArray(n.data.skills) ? n.data.skills : [],
        position: n.position,
      }));
      const savedAfterRun: AfterRunWorkerConfig[] = afterRun.map((w) => ({
        id: w.id,
        name: w.name.trim() || 'After-run worker',
        type: w.type,
        model: (w.model || '').trim(),
        effort: (w.effort || '').trim().toLowerCase(),
        variant: (w.variant || '').trim(),
        instructions: w.instructions.trim(),
        ending_prompt: (w.ending_prompt || '').trim(),
        handoff_prompt: (w.handoff_prompt || '').trim(),
        handoff_enabled: w.handoff_enabled !== false,
        skills: Array.isArray(w.skills) ? w.skills : [],
        interval: w.interval,
      }));

      const savedName = workflowName.trim() || 'Workflow';
      const savedWorkflow = await onSaveWorkflow({
        id: workflow?.id || 'workflow-v1',
        name: savedName,
        version: loadedVersionRef.current,
        active: true,
        nodes: savedNodes,
        edges: persistentEdges(edges),
        mode,
        before_run: beforeRun,
        after_run: savedAfterRun,
      });
      setBaselineMode(mode);

      loadedVersionRef.current = savedWorkflow.version;
      // Align the draft with what was sent so the dirty marker clears even
      // before the server echo arrives (the adopt effect refreshes the
      // baseline from server state afterwards).
      setWorkflowName(savedName);
      setBaselineKey(draftSignature(savedName, nodes, edges, savedAfterRun, beforeRun));
      setSaveConflict(false);
      setSaveMessage('Workflow saved.');
      window.setTimeout(() => setSaveMessage(null), 3000);
      return true;
    } catch (error) {
      if ((error as { status?: number }).status === 409) setSaveConflict(true);
      setErrorMessage(error instanceof Error ? error.message : 'Could not save workflow.');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const actionErrorMessage = (error: unknown, fallback: string) =>
    error instanceof Error ? error.message : fallback;

  // Tab actions below are guarded: switching, creating, or deleting with
  // unsaved changes opens the Save/Discard/Stay dialog instead of acting,
  // so edits are never silently lost or leaked into another tab.
  // (Ref mirror: tab buttons may hold a stale closure between renders.)
  const isDirtyRef = useRef(false);
  isDirtyRef.current = isDirty;

  const requestSwitch = useCallback((targetId: string) => {
    if (!workflow || targetId === workflow.id) return;
    if (!isDirtyRef.current) {
      onSelectWorkflow(targetId);
      return;
    }
    setPendingAction({ type: 'switch', targetId });
  }, [workflow, onSelectWorkflow]);

  const doCreate = async (draft: CatalogWorkflowDraft | null = null) => {
    setActionBusy(true);
    setWorkflowActionError(null);
    try {
      await onCreateWorkflow(draft);
    } catch (error) {
      setWorkflowActionError(actionErrorMessage(error, 'Could not create workflow.'));
    } finally {
      setActionBusy(false);
    }
  };

  const requestCreate = async (draft: CatalogWorkflowDraft | null) => {
    if (!workflow || !isDirty) {
      await doCreate(draft);
      return;
    }
    setPendingAction({ type: 'create', draft });
  };
  const [library, setLibrary] = useState<'templates' | 'agents' | null>(null);
  const addAfterRunWorker = (from?: CatalogWorker) => {
    const taken = new Set([...nodes.map((node) => node.id), ...afterRun.map((worker) => worker.id), ...(beforeRun ? [beforeRun.id] : [])]);
    let id = from ? from.id : `after-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    for (let n = 2; taken.has(id); n += 1) id = `${from?.id}-${n}`;
    setAfterRun((current) => [...current, from
      ? { id, name: from.name, type: from.type, model: from.model, effort: from.effort, variant: from.variant, instructions: from.instructions, ending_prompt: from.ending_prompt, handoff_prompt: from.handoff_prompt, handoff_enabled: false, skills: [], interval: from.interval ?? 5 }
      : { id, name: `After-run ${current.length + 1}`, type: 'agy', model: 'gemini-3.8-flash-low', effort: '', variant: '', instructions: defaultNewInstructions, ending_prompt: defaultEndingPrompt, handoff_prompt: '', handoff_enabled: false, skills: [], interval: 3 }]);
    selectAfterRunWorker(id);
    setWorkerListTab('after');
    setErrorMessage(null);
  };

  const doDelete = async (targetId: string) => {
    setConfirmDeleteId(null);
    setActionBusy(true);
    setWorkflowActionError(null);
    try {
      await onDeleteWorkflow(targetId);
    } catch (error) {
      setWorkflowActionError(actionErrorMessage(error, 'Could not delete workflow.'));
    } finally {
      setActionBusy(false);
    }
  };

  const requestDelete = (targetId: string) => {
    if (workflow && targetId === workflow.id && isDirty) {
      setPendingAction({ type: 'delete', targetId });
      return;
    }
    setConfirmDeleteId(targetId);
  };

  const doSetDefault = async (targetId: string) => {
    setActionBusy(true);
    setWorkflowActionError(null);
    try {
      await onSetDefaultWorkflow(targetId);
    } catch (error) {
      setWorkflowActionError(actionErrorMessage(error, 'Could not change the default workflow.'));
    } finally {
      setActionBusy(false);
    }
  };

  const openRenameWorkflow = (id: string, name: string) => {
    setRenamingWorkflow({ id, name });
    setRenameWorkflowInput(name);
    setWorkflowActionError(null);
  };

  const submitRenameWorkflow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renamingWorkflow || actionBusy) return;
    const trimmed = renameWorkflowInput.trim();
    if (!trimmed || trimmed === renamingWorkflow.name) {
      setRenamingWorkflow(null);
      return;
    }
    setActionBusy(true);
    setWorkflowActionError(null);
    try {
      const renamed = await onRenameWorkflow(renamingWorkflow.id, trimmed, renamingWorkflow.id === workflow?.id ? loadedVersionRef.current : workflows.find((item) => item.id === renamingWorkflow.id)?.version || 1);
      // Keep the open draft in sync when renaming the selected tab so the
      // canvas does not report a phantom unsaved change afterwards.
      if (workflow && renamingWorkflow.id === workflow.id) { setWorkflowName(trimmed); loadedVersionRef.current = renamed.version; }
      setRenamingWorkflow(null);
    } catch (error) {
      if ((error as { status?: number }).status === 409) setSaveConflict(true);
      setWorkflowActionError(actionErrorMessage(error, 'Could not rename workflow.'));
    } finally {
      setActionBusy(false);
    }
  };

  // Dirty-dialog choices. Save keeps the modal open on failure so the user
  // can fix validation/server errors, or pick Discard/Stay instead — edits
  // are never dropped by a failed save.
  const handleDirtySave = async () => {
    const ok = await save();
    if (!ok) return;
    const action = pendingAction;
    setPendingAction(null);
    if (!action) return;
    if (action.type === 'switch') onSelectWorkflow(action.targetId);
    else if (action.type === 'create') await doCreate(action.draft);
    else await doDelete(action.targetId);
  };

  const handleDirtyDiscard = async () => {
    const action = pendingAction;
    setPendingAction(null);
    if (workflow) {
      loadWorkflowIntoCanvas(workflow);
      setSaveMessage(null);
      setErrorMessage(null);
    }
    if (!action) return;
    if (action.type === 'switch') onSelectWorkflow(action.targetId);
    else if (action.type === 'create') await doCreate(action.draft);
    else setConfirmDeleteId(action.targetId);
  };

  const chainOrder = forwardChainIds(nodes, edges);
  const selectedLoop = edges.find((edge) => edge.id === selectedLoopId) as (Edge & WorkflowEdge) | undefined;
  const openLoopEditor = (id: string) => {
    const edge = edges.find((item) => item.id === id) as (Edge & WorkflowEdge) | undefined;
    setSelectedLoopId(id); setLoopChecksText(JSON.stringify(edge?.acceptance_checks || [], null, 2)); setLoopEditorError(null);
  };
  const updateLoop = (patch: Partial<WorkflowEdge>) => setEdges((current) => current.map((edge) => edge.id === selectedLoopId ? { ...edge, ...patch } : edge));
  const connectWorkers = (connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target) { setErrorMessage('Connect distinct workers.'); return; }
    const sourceIndex = chainOrder.indexOf(connection.source);
    const targetIndex = chainOrder.indexOf(connection.target);
    if (sourceIndex >= 0 && targetIndex >= 0 && sourceIndex > targetIndex) {
      if (mode === 'room' || mode === 'led' || mode === 'led-direct') { setErrorMessage('A team room has no repair loop: teammates ask each other for fixes directly. Switch to chain mode to add one.'); return; }
      if (edges.some((edge) => (edge as Edge & WorkflowEdge).kind === 'loop')) { setErrorMessage('Only one repair loop is supported.'); return; }
      const id = `loop-${Date.now().toString(36)}`;
      const edge = { id, source: connection.source, target: connection.target, kind: 'loop', criteria: '', max_passes: 3, acceptance_checks: [] };
      setEdges((current) => [...current, edge]); setSelectedLoopId(id); setLoopChecksText('[]'); setLoopEditorError(null);
    } else setEdges((current) => addEdge(connection, current));
  };
  const loadPromptPreview = async (nodeId: string) => {
    const requestId = ++previewRequestRef.current;
    setPreviewLoading(true); setPromptPreview(null);
    try {
      const response = await fetch('/v1/workflows/preview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        workflow: { ...workflow, name: workflowName, nodes: nodes.map((node) => ({ ...node.data, id: node.id, position: node.position })), edges: persistentEdges(edges), mode, before_run: beforeRun, after_run: afterRun }, node_id: nodeId,
      }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not preview the prompt.');
      if (requestId === previewRequestRef.current) setPromptPreview(data.prompt);
    } catch (error) { if (requestId === previewRequestRef.current) setErrorMessage(error instanceof Error ? error.message : String(error)); }
    finally { if (requestId === previewRequestRef.current) setPreviewLoading(false); }
  };
  const selectedNode = nodes.find((n) => n.id === selectedId);
  const selectedAfterRun = afterRun.find((w) => w.id === selectedAfterRunId) || null;

  const updateAfterRunWorker = (id: string, patch: Partial<AfterRunWorkerConfig>) => {
    setAfterRun((curr) =>
      curr.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry))
    );
  };

  const removeAfterRunWorker = (id: string) => {
    setAfterRun((curr) => curr.filter((entry) => entry.id !== id));
    setSelectedAfterRunId((curr) => (curr === id ? null : curr));
    setErrorMessage(null);
  };

  const selectAfterRunWorker = (id: string) => {
    setWorkerListTab('after');
    updatePanel('inspector', { collapsed: false });
    setSelectedAfterRunId(id);
    setSelectedId(null);
    setAfterRunCustomVariant(false);
  };

  const selectChainNode = (id: string) => {
    setWorkerListTab('chain');
    updatePanel('inspector', { collapsed: false });
    setSelectedId(id);
    setSelectedAfterRunId(null);
  };

  useEffect(() => {
    setCustomModelMode(false);
  }, [selectedId]);

  return (
    <div className="editor-view">
      <header className="editor-header">
        <div className="workflow-heading">
          <details ref={workflowPickerRef} className="workflow-picker" onKeyDown={(event) => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); } }}>
            <summary><h2>{workflowName || 'Choose workflow'}</h2><FiChevronDown /></summary>
            <div className="workflow-picker-menu">
              <input aria-label="Search workflows" placeholder="Search workflows…" value={workflowSearch} onChange={(event) => setWorkflowSearch(event.target.value)} />
              <div className="workflow-options">
                {workflows.filter((item) => item.name.toLocaleLowerCase().includes(workflowSearch.toLocaleLowerCase())).map((item) => <button type="button" className={`workflow-option ${item.id === workflow?.id ? 'active' : ''}`} key={item.id} onClick={() => { requestSwitch(item.id); if (workflowPickerRef.current) workflowPickerRef.current.open = false; }}>
                  <span>{item.name}</span>{item.id === defaultWorkflowId && <FiStar aria-label="Default workflow" />}{item.id === workflow?.id && <FiCheck />}
                </button>)}
                {!workflows.some((item) => item.name.toLocaleLowerCase().includes(workflowSearch.toLocaleLowerCase())) && <p className="muted">No matching workflows.</p>}
              </div>
              <button type="button" className="btn-secondary full-width" disabled={actionBusy} onClick={() => { setLibrary('templates'); if (workflowPickerRef.current) workflowPickerRef.current.open = false; }}><FiPlus /> New workflow</button>
            </div>
          </details>
          <span className={`save-state ${isDirty ? 'unsaved' : ''}`} aria-live="polite">{isDirty ? 'Unsaved changes' : saveMessage || `${nodes.length} workers`}</span>
        </div>
        <div className="editor-header-actions">
          <details ref={actionsRef} className="workflow-actions" onKeyDown={(event) => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); } }}><summary aria-label="Workflow actions" title="Workflow actions"><FiMoreHorizontal /></summary>
            <div className="workflow-picker-menu" onClick={() => { if (actionsRef.current) actionsRef.current.open = false; }}>
              <button type="button" disabled={!workflow || actionBusy} onClick={() => workflow && openRenameWorkflow(workflow.id, workflow.name)}><FiEdit2 /> Rename workflow</button>
              <button type="button" disabled={!workflow || isDefaultTab || actionBusy} onClick={() => workflow && void doSetDefault(workflow.id)}><FiStar /> Set as default</button>
              <button type="button" className="text-danger" disabled={!workflow || !canDeleteTab || actionBusy} title={!canDeleteTab ? 'The last or default workflow cannot be deleted' : undefined} onClick={() => workflow && requestDelete(workflow.id)}><FiTrash2 /> Delete workflow</button>
            </div>
          </details>
          <button type="button" className="btn-primary" disabled={!workflow || saving} onClick={() => void save()}><FiSave /> {saving ? 'Saving…' : 'Save workflow'}</button>
        </div>
      </header>
      <div className="canvas-layout" ref={layoutRef}>
      <ResizablePanel id="workers" sizing={sizing.workers} className="canvas-palette">
        <div className="inspector-header"><h3>Workers</h3></div>
        <Tabs value={workerListTab} onChange={setWorkerListTab} tabs={[{ id: 'before', label: 'Before-run' }, { id: 'chain', label: 'Chain' }, { id: 'after', label: 'After-run' }]} label="Worker lists" prefix="workers" />
        <div className="palette-content" id="workers-content" role="tabpanel" aria-labelledby={`workers-tab-${workerListTab}`}>
          <div hidden={workerListTab !== 'before'}>
            {beforeRun ? <button type="button" className="palette-worker-item active" onClick={() => updatePanel('inspector', { collapsed: false })}><span className="item-icon"><FiCpu /></span><span className="item-info"><strong>{beforeRun.name}</strong><span>{gatedJobData?.before_run?.status || (beforeRun.model ? 'Before workflow start' : 'Choose a model')}</span></span></button>
              : <button type="button" className="btn-secondary full-width" onClick={() => {
                const taken = new Set([...nodes.map(n => n.id), ...afterRun.map(w => w.id)]);
                let id = 'before-run'; for (let n = 2; taken.has(id); n++) id = `before-run-${n}`;
                setBeforeRun({ id, name: 'Before-run', type: adapterCatalog[0]?.id || 'agy', model: '', instructions: '', ending_prompt: '', handoff_prompt: '', skills: [] });
                updatePanel('inspector', { collapsed: false });
              }}><FiPlus /> Add before-run agent</button>}
          </div>
          <div hidden={workerListTab !== 'chain'}>
            <button type="button" className="btn-secondary full-width" onClick={() => setLibrary('agents')}><FiPlus /> Add worker</button>
            <div className="palette-worker-list">
              {nodes.length === 0 && <p className="muted">Add your first worker to start a chain.</p>}
              {nodes.map((node) => <button type="button" key={node.id} className={`palette-worker-item ${node.id === selectedId ? 'active' : ''}`} onClick={() => selectChainNode(node.id)} onContextMenu={(event) => handleNodeContextMenu(event, node.id)}>
                <span className="item-icon"><FiCpu /></span><span className="item-info"><strong>{node.data.name}</strong><span>{adapterLabel(adapterCatalog, node.data.type)} · {node.data.model || 'choose a model'}</span></span>
              </button>)}
            </div>
          </div>
          <div hidden={workerListTab !== 'after'}>
            <p className="muted">Independent workers scheduled after successful main runs.</p>
            <button type="button" className="btn-secondary full-width" onClick={() => addAfterRunWorker()}><FiPlus /> Add after-run worker</button>
            <div className="palette-worker-list">{afterRun.map((worker) => <button type="button" className={`palette-worker-item ${worker.id === selectedAfterRunId ? 'active' : ''}`} key={worker.id} onClick={() => selectAfterRunWorker(worker.id)}>
              <span className="item-icon"><FiClock /></span><span className="item-info"><strong>{worker.name}</strong><span>Every {worker.interval} successful runs</span></span>
            </button>)}</div>
          </div>
        </div>
      </ResizablePanel>

      <div className="canvas-wrapper">
        <div className="canvas-toolbar">
          <div className="mode-toggle" role="radiogroup" aria-label="How the workers run">
            <button type="button" role="radio" aria-checked={mode === 'chain'} className={mode === 'chain' ? 'active' : ''} title="Workers run in order and pass handoffs" onClick={() => setMode('chain')}>Chain</button>
            <button type="button" role="radio" aria-checked={mode === 'room'} className={mode === 'room' ? 'active' : ''} title="Workers talk to each other: the first worker starts, any worker can ask or tell the others, and the job ends when one completes it" onClick={() => setMode('room')}>Team room</button>
            <button type="button" role="radio" aria-checked={mode === 'talkback'} className={mode === 'talkback' ? 'active' : ''} title="Workers run in order with the repair loop, pass their final messages down the chain, and can ask or tell each other while they work" onClick={() => setMode('talkback')}>Chain + talk-back</button>
            <button type="button" role="radio" aria-checked={mode === 'led'} className={mode === 'led' ? 'active' : ''} title="The Queen acts as the user: each worker's report goes to her, she replies to workers (like follow-up questions) and relays between them, then closes the job" onClick={() => setMode('led')}>Queen-led</button>
            <button type="button" role="radio" aria-checked={mode === 'led-direct'} className={mode === 'led-direct' ? 'active' : ''} title="Queen-led, and the workers may also ask or tell each other directly" onClick={() => setMode('led-direct')}>Queen-led + direct</button>
          </div>
          <button type="button" className="btn-secondary" onClick={() => setLibrary('agents')}><FiPlus /> Add worker</button>
          <button type="button" className="btn-secondary" aria-expanded={!preferences.workers.collapsed} aria-controls="panel-workers" onClick={() => updatePanel('workers', { collapsed: !preferences.workers.collapsed })}><FiSidebar /> Workers</button>
          {(selectedNode || selectedAfterRun || beforeRun) && preferences.inspector.collapsed && <button type="button" className="btn-secondary" onClick={() => updatePanel('inspector', { collapsed: false })}><FiCpu /> Worker settings</button>}
          <span className="muted text-xs canvas-hint">Connect workers from left to right</span>
        </div>

        {workflowActionError && (
          <div className="canvas-error-banner" role="alert">
            <FiAlertCircle /> <span>{workflowActionError}</span>
            <button type="button" className="btn-sm btn-secondary" onClick={() => setWorkflowActionError(null)}>
              Dismiss
            </button>
          </div>
        )}

        {activeError && (
          <div className="canvas-error-banner" role="alert">
            <FiAlertCircle /> <span>{activeError}</span>
            {saveConflict && workflow && <button type="button" className="btn-secondary" onClick={() => loadWorkflowIntoCanvas(workflow)}>Reload saved workflow (discard draft)</button>}
          </div>
        )}

        {!nodes.length && <div className="canvas-empty-state"><FiCpu /><h2>Start with a worker</h2><p className="muted">Add workers, connect your chain, and shape how the work gets done.</p>
          <div className="canvas-empty-actions"><button type="button" className="btn-primary" onClick={() => setLibrary('agents')}><FiPlus /> Add a worker</button><button type="button" className="btn-secondary" onClick={() => setLibrary('templates')}>Start from a template</button></div></div>}
        <ReactFlow
          onInit={setFlow}
          nodes={nodes.map((node) => {
            const listed = modelCatalog[node.data.type];
            const model = (node.data.model || '').trim();
            const modelNote = !model ? 'missing' : Array.isArray(listed) && listed.length && !listed.some((item) => item.id === model) ? 'unknown' : undefined;
            return modelNote === node.data.modelNote ? node : { ...node, data: { ...node.data, modelNote } };
          })}
          edges={edges.map((edge) => (edge as Edge & WorkflowEdge).kind === 'loop' ? { ...edge, type: 'repairLoop', data: { onConfigure: () => openLoopEditor(edge.id) } } : edge)}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={connectWorkers}
          onNodeClick={(_, node) => {
            selectChainNode(node.id);
            setContextMenu(null);
          }}
          onNodeContextMenu={(event, node) => handleNodeContextMenu(event, node.id)}
          onNodeDoubleClick={(_, node) => selectChainNode(node.id)}
          onSelectionChange={({ nodes: selected }) => { if (selected.length === 1 && selected[0].id !== selectedId) selectChainNode(selected[0].id); }}
          onNodesDelete={handleNodesDelete}
          onPaneClick={() => setContextMenu(null)}
          onPaneContextMenu={(event) => {
            event.preventDefault();
            setContextMenu(null);
          }}
          onMoveStart={() => setContextMenu(null)}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ padding: .08, maxZoom: 1 }}
          minZoom={0.25}
          maxZoom={1.5}
        >
          <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
          <Controls />
          <MiniMap
            nodeColor={() => 'var(--border-medium)'}
            maskColor="var(--minimap-mask)"
            style={{ backgroundColor: 'var(--bg-panel)' }}
          />
        </ReactFlow>
      </div>

      <ResizablePanel id="inspector" side="right" sizing={sizing.inspector} className="node-inspector">
        {workerListTab === 'before' && beforeRun ? <BeforeRunEditor key={`${workflow?.id}:${beforeRun.id}`} worker={beforeRun} adapters={adapterCatalog} models={modelCatalog} skills={warehouseSkills}
          update={patch => setBeforeRun(current => current ? { ...current, ...patch } : null)} remove={() => setBeforeRun(null)}
          refreshModels={() => void fetchModels(true)} modelsLoading={modelsLoading} modelsError={modelsError}
          chooseSkill={() => void handlePickFromFileManager()} importSkill={doImportPath} uploadSkill={handleBrowserFolderUpload} importError={importError} importing={importing}
          preview={() => void loadPromptPreview(beforeRun.id)} previewLoading={previewLoading} prompt={promptPreview} /> : selectedAfterRun ? (
          <>
            <div className="inspector-header">
              <h3>{selectedAfterRun.name || 'After-run worker configuration'}</h3>
              <button
                aria-label="Delete after-run worker"
                className="btn-icon-only text-danger"
                title="Delete after-run worker"
                onClick={() => removeAfterRunWorker(selectedAfterRun.id)}
              >
                <FiTrash2 />
              </button>
            </div>
            <InspectorFields afterRun key={selectedAfterRun.id}>
              <div className="info-card">
                <div className="info-row">
                  <span className="muted">Execution</span>
                  <code>Independent, no handoffs</code>
                </div>
                <div className="info-row">
                  <span className="muted">Schedule</span>
                  <code>Every {selectedAfterRun.interval} successful run{selectedAfterRun.interval === 1 ? '' : 's'}</code>
                </div>
              </div>

              <div className="field-group">
                <label htmlFor="after-run-name">Worker name</label>
                <input
                  id="after-run-name"
                  value={selectedAfterRun.name}
                  onChange={(e) => updateAfterRunWorker(selectedAfterRun.id, { name: e.target.value })}
                />
              </div>

              <div className="field-group">
                <label htmlFor="after-run-interval">Run every N successful main runs</label>
                <input
                  id="after-run-interval"
                  type="number"
                  min={1}
                  max={1000000}
                  step={1}
                  value={selectedAfterRun.interval}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    updateAfterRunWorker(selectedAfterRun.id, { interval: Number.isFinite(n) ? Math.floor(n) : selectedAfterRun.interval });
                  }}
                />
              </div>

              <div className="field-group">
                <label htmlFor="after-run-type">CLI Adapter</label>
                <select
                  id="after-run-type"
                  value={selectedAfterRun.type}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    const nextMeta = adapterCatalog.find((a) => a.id === nextType) || FALLBACK_ADAPTERS.find((a) => a.id === nextType);
                    setAfterRunCustomVariant(false);
                    updateAfterRunWorker(selectedAfterRun.id, {
                      type: nextType,
                      model: selectedAfterRun.model || nextMeta?.defaultModel || '',
                      effort: '',
                      variant: '',
                    });
                  }}
                >
                  {adapterCatalog.map((a) => (
                    <option key={a.id} value={a.id}>{adapterOptionLabel(a)}</option>
                  ))}
                </select>
              </div>

              <div className="field-group">
                <div className="field-header">
                  <label htmlFor="after-run-model">Model ID</label>
                  <div className="field-header-actions">
                    <button
                      type="button"
                      className="btn-link text-xs"
                      onClick={() => void fetchModels(true)}
                      disabled={modelsLoading}
                      title="Reload live model list from CLIs"
                    >
                      {modelsLoading ? 'Loading…' : 'Refresh'}
                    </button>
                  </div>
                </div>
                <input
                  id="after-run-model"
                  list="after-run-model-list"
                  value={selectedAfterRun.model}
                  placeholder={(() => { const fallback = (adapterCatalog.find((a) => a.id === selectedAfterRun.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedAfterRun.type))?.defaultModel; return fallback ? `Choose a model, e.g. ${fallback}` : 'Enter a model ID'; })()}
                  onChange={(e) => updateAfterRunWorker(selectedAfterRun.id, { model: e.target.value })}
                />
                <datalist id="after-run-model-list">
                  {(modelCatalog[selectedAfterRun.type] || []).map((o) => (
                    <option key={o.id} value={o.id}>{o.label}</option>
                  ))}
                </datalist>
                {modelsError && <p className="text-xs text-danger">{modelsError}</p>}
              </div>

              {((adapterCatalog.find((a) => a.id === selectedAfterRun.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedAfterRun.type))?.supportsEffort) && (
                <div className="field-group">
                  <label htmlFor="after-run-effort">Thinking level</label>
                  {(() => {
                    const selectedMeta = adapterCatalog.find((a) => a.id === selectedAfterRun.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedAfterRun.type);
                    const entry = (modelCatalog[selectedAfterRun.type] || []).find((o) => o.id === selectedAfterRun.model);
                    const levels = entry?.efforts && entry.efforts.length > 0 ? entry.efforts : selectedMeta?.effortLevels || [];
                    const defaultLevel = entry?.default_effort || selectedMeta?.defaultEffort || null;
                    return (
                      <select
                        id="after-run-effort"
                        value={selectedAfterRun.effort || ''}
                        onChange={(e) => updateAfterRunWorker(selectedAfterRun.id, { effort: e.target.value })}
                      >
                        <option value="">{defaultLevel ? `Auto (model default: ${defaultLevel})` : `Auto (let ${selectedMeta?.label || 'the CLI'} decide)`}</option>
                        {levels.map((level) => (
                          <option key={level} value={level}>
                            {level}{level === defaultLevel ? ' (default)' : ''}
                          </option>
                        ))}
                      </select>
                    );
                  })()}
                </div>
              )}

              {((adapterCatalog.find((a) => a.id === selectedAfterRun.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedAfterRun.type))?.supportsVariant) && (
                <div className="field-group">
                  <label htmlFor="after-run-variant">Thinking level</label>
                  {(() => {
                    const model = (modelCatalog[selectedAfterRun.type] || []).find((o) => o.id === selectedAfterRun.model);
                    const variants = model?.variants || [];
                    const variant = selectedAfterRun.variant || '';
                    const custom = afterRunCustomVariant || Boolean(variant && !variants.includes(variant));
                    return (
                      <>
                        <select
                          id="after-run-variant"
                          value={custom ? '__custom' : variant}
                          onChange={(e) => {
                            if (e.target.value === '__custom') {
                              setAfterRunCustomVariant(true);
                              return;
                            }
                            setAfterRunCustomVariant(false);
                            updateAfterRunWorker(selectedAfterRun.id, { variant: e.target.value });
                          }}
                        >
                          <option value="">Auto</option>
                          {variants.map((level) => <option key={level} value={level}>{level}</option>)}
                          {(!model || custom) && <option value="__custom">Custom…</option>}
                        </select>
                        {custom && (
                          <input
                            aria-label="Custom thinking level"
                            value={variant}
                            placeholder="Variant name"
                            onChange={(e) => updateAfterRunWorker(selectedAfterRun.id, { variant: e.target.value })}
                          />
                        )}
                      </>
                    );
                  })()}
                </div>
              )}

              <div className="field-group" data-section="instructions">
                <div className="field-header">
                  <label htmlFor="after-run-instructions">Worker instructions</label>
                  <span className="muted text-xs">Prompt-guided behavior</span>
                </div>
                <ExpandableTextarea
                  id="after-run-instructions"
                  rows={10}
                  className="code-font"
                  value={selectedAfterRun.instructions}
                  onChange={(e) => updateAfterRunWorker(selectedAfterRun.id, { instructions: e.target.value })}
                />
              </div>

              <div className="field-group" data-section="instructions">
                <div className="field-header">
                  <label htmlFor="after-run-ending-prompt">Ending prompt</label>
                  <span className="muted text-xs">Injected at prompt end</span>
                </div>
                <ExpandableTextarea
                  id="after-run-ending-prompt"
                  rows={4}
                  className="code-font"
                  value={selectedAfterRun.ending_prompt ?? ''}
                  placeholder="Optional closing instructions appended to this worker's prompt."
                  onChange={(e) => updateAfterRunWorker(selectedAfterRun.id, { ending_prompt: e.target.value })}
                />
                <p className="text-xs muted">After-run workers never exchange handoffs, so there are no handoff controls here.</p>
              </div>

              <div className="field-group" data-section="skills">
                <div className="field-header">
                  <label>Assigned skills</label>
                  <div className="field-header-actions">
                    <button
                      type="button"
                      className="btn-link text-xs"
                      onClick={() => void handlePickFromFileManager()}
                      title="Open file manager to choose a skill"
                    >
                      <FiFolder style={{ marginRight: 4, verticalAlign: 'text-bottom' }} />
                      Choose…
                    </button>
                    <button
                      type="button"
                      className="btn-link text-xs"
                      onClick={() => setShowImportForm((prev) => !prev)}
                    >
                      {showImportForm ? 'Close' : '+ Import skill'}
                    </button>
                  </div>
                </div>

                {showImportForm && (
                  <form onSubmit={handleImportSkill} className="import-skill-form">
                    <span className="text-xs muted">Choose a local skill folder or enter its path:</span>
                    <div className="import-input-row">
                      <input
                        id="after-run-import-path"
                        placeholder="/path/to/skill-folder"
                        value={importPath}
                        onChange={(e) => setImportPath(e.target.value)}
                        disabled={importing}
                      />
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        title="Open file manager to choose a skill"
                        onClick={() => void handlePickFromFileManager()}
                        disabled={importing}
                      >
                        <FiFolder /> Browse…
                      </button>
                      <button
                        type="submit"
                        className="btn-primary btn-sm"
                        disabled={importing}
                        title={importPath.trim() ? "Import from entered path" : "Open file manager to choose a skill"}
                      >
                        {importing ? 'Importing…' : 'Import'}
                      </button>
                      <input
                        type="file"
                        ref={fileInputRef}
                        // @ts-expect-error webkitdirectory is standard in browsers but not typed in React types
                        webkitdirectory=""
                        directory=""
                        style={{ display: 'none' }}
                        onChange={handleBrowserFolderUpload}
                      />
                    </div>
                    {importError && <p className="text-danger text-xs">{importError}</p>}
                  </form>
                )}

                {warehouseSkills.length === 0 ? (
                  <div className="empty-skills-notice">
                    <p className="muted text-xs">No skills imported into warehouse yet.</p>
                  </div>
                ) : (
                  <div className="skill-checkbox-list">
                    {warehouseSkills.map((sk) => {
                      const isAssigned = (selectedAfterRun.skills || []).includes(sk.id);
                      return (
                        <label key={sk.id} className={`skill-checkbox-item ${isAssigned ? 'assigned' : ''}`}>
                          <input
                            type="checkbox"
                            checked={isAssigned}
                            onChange={(e) => {
                              const currentSkills = selectedAfterRun.skills || [];
                              const nextSkills = e.target.checked
                                ? [...currentSkills, sk.id]
                                : currentSkills.filter((id) => id !== sk.id);
                              updateAfterRunWorker(selectedAfterRun.id, { skills: nextSkills });
                            }}
                          />
                          <div className="skill-item-info">
                            <span className="skill-item-name">{sk.name}</span>
                            <span className="skill-item-desc text-xs muted">{sk.description}</span>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            </InspectorFields>
          </>
        ) : selectedNode ? (
          <>
            <div className="inspector-header">
              <h3>{selectedNode.data.name || 'Worker configuration'}</h3>
              <button
                aria-label="Delete worker"
                className="btn-icon-only text-danger"
                title="Delete worker"
                onClick={() => removeWorker(selectedNode.id)}
              >
                <FiTrash2 />
              </button>
            </div>
            <InspectorFields key={selectedNode.id}>
              <div className="field-group">
                <button type="button" className="btn-secondary full-width" onClick={() => setTranscriptNode(selectedNode.data)}>
                  <FiFileText /> View transcripts
                </button>
              </div>
              <div className="field-group" data-section="instructions">
                <button type="button" className="btn-secondary full-width" disabled={previewLoading} onClick={() => void loadPromptPreview(selectedNode.id)}>{previewLoading ? 'Loading…' : 'Preview configured prompt'}</button>
                {promptPreview && <details open><summary>Configured prompt · placeholders resolve at execution</summary><pre className="prompt-preview-block">{promptPreview}</pre></details>}
              </div>
              <div className="field-group" data-section="context">
                <label>Additional upstream context</label>
                <p className="text-xs muted">The enabled immediate predecessor and repair findings are included automatically. Select extra upstream workers here.</p>
                {!chainOrder.length && <p className="text-xs muted">Connect the forward chain first.</p>}
                {nodes.filter((node) => chainOrder.indexOf(node.id) >= 0 && chainOrder.indexOf(node.id) < chainOrder.indexOf(selectedNode.id)).map((node) => <label className="skill-checkbox-item" key={node.id}>
                  <input type="checkbox" disabled={node.data.handoff_enabled === false && !(selectedNode.data.context_sources || []).includes(node.id)} checked={(selectedNode.data.context_sources || []).includes(node.id)} onChange={(event) => updateSelectedNode({ context_sources: event.target.checked ? [...(selectedNode.data.context_sources || []), node.id] : (selectedNode.data.context_sources || []).filter((id) => id !== node.id) })} />
                  <span>{node.data.name}{node.data.handoff_enabled === false ? ' · handoff disabled' : ''}</span>
                </label>)}
                {(selectedNode.data.context_sources || []).filter((id) => !nodes.some((node) => node.id === id) || chainOrder.indexOf(id) >= chainOrder.indexOf(selectedNode.id)).map((id) => <button type="button" className="btn-secondary" key={id} onClick={() => updateSelectedNode({ context_sources: (selectedNode.data.context_sources || []).filter((source) => source !== id) })}>Remove unavailable source: {id}</button>)}
              </div>
              <div className="field-group">
                <label htmlFor="worker-name">Worker name</label>
                <input
                  id="worker-name"
                  value={selectedNode.data.name}
                  onChange={(e) => updateSelectedNode({ name: e.target.value })}
                />
              </div>

              <div className="field-group">
                <label htmlFor="worker-type">CLI Adapter</label>
                <select
                  id="worker-type"
                  value={selectedNode.data.type}
                  onChange={(e) => {
                    const nextType = e.target.value;
                    const nextMeta = adapterCatalog.find((a) => a.id === nextType) || FALLBACK_ADAPTERS.find((a) => a.id === nextType);
                    const catalog = modelCatalog[nextType] || [];
                    const fallback = nextMeta?.defaultModel ?? '';
                    setCustomModelMode(false);
                    setOpencodeProvider('');
                    setOpencodeSearch('');
                    setOpencodeCustomVariant(false);
                    updateSelectedNode({
                      type: nextType,
                      model: nextMeta?.modelPicker === 'provider-search' ? '' : catalog.length > 0 ? catalog[0].id : fallback,
                      effort: '',
                      variant: '',
                    });
                  }}
                >
                  {adapterCatalog.map((a) => (
                    <option key={a.id} value={a.id}>{adapterOptionLabel(a)}</option>
                  ))}
                </select>
              </div>

              <div className="field-group">
                <div className="field-header">
                  <label htmlFor="worker-model">Model ID</label>
                  <div className="field-header-actions">
                    <button
                      type="button"
                      className="btn-link text-xs"
                      onClick={() => void fetchModels(true)}
                      disabled={modelsLoading}
                      title="Reload live model list from CLIs"
                    >
                      {modelsLoading ? 'Loading…' : 'Refresh'}
                    </button>
                  </div>
                </div>
                {((adapterCatalog.find((a) => a.id === selectedNode.data.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedNode.data.type))?.modelPicker === 'provider-search') ? (() => {
                  const catalogList = modelCatalog[selectedNode.data.type] || [];
                  const providers = [...new Set(catalogList.map((o) => o.provider || (o.id.includes('/') ? o.id.slice(0, o.id.indexOf('/')) : '' )).filter(Boolean))];
                  const selectedProvider = selectedNode.data.model.includes('/')
                    ? selectedNode.data.model.slice(0, selectedNode.data.model.indexOf('/'))
                    : opencodeProvider || providers[0] || '';
                  const options = catalogList.filter((o) => (o.provider || (o.id.includes('/') ? o.id.slice(0, o.id.indexOf('/')) : '')) === selectedProvider
                    && `${o.label} ${o.id}`.toLocaleLowerCase().includes(opencodeSearch.toLocaleLowerCase()));
                  const selectedModel = catalogList.find((o) => o.id === selectedNode.data.model);
                  const known = Boolean(selectedModel);
                  const visibleOptions = selectedModel?.provider === selectedProvider && !options.some((o) => o.id === selectedModel.id)
                    ? [selectedModel, ...options]
                    : options;
                  return (
                    <>
                      {providers.length > 0 && (
                        <>
                          <label htmlFor="opencode-provider">Provider</label>
                          <select id="opencode-provider" value={selectedProvider} onChange={(e) => {
                            setOpencodeProvider(e.target.value);
                            setOpencodeCustomVariant(false);
                            updateSelectedNode({ model: '', variant: '' });
                          }}>
                            {providers.map((provider) => <option key={provider} value={provider}>{provider}</option>)}
                          </select>
                          <label htmlFor="opencode-search">Search models</label>
                          <input id="opencode-search" value={opencodeSearch} placeholder="Search model names or IDs" onChange={(e) => setOpencodeSearch(e.target.value)} />
                          <select
                            id="worker-model"
                            value={known && selectedNode.data.model.startsWith(`${selectedProvider}/`) ? selectedNode.data.model : ''}
                            onChange={(e) => {
                              const next = catalogList.find((o) => o.id === e.target.value);
                              const currentVariant = selectedNode.data.variant || '';
                              setOpencodeCustomVariant(false);
                              updateSelectedNode({
                                model: e.target.value,
                                ...(currentVariant && !next?.variants?.includes(currentVariant) ? { variant: '' } : {}),
                              });
                            }}
                          >
                            <option value="">Choose a model…</option>
                            {visibleOptions.map((o) => <option key={o.id} value={o.id}>{o.label}{o.id === selectedModel?.id && !options.some((entry) => entry.id === o.id) ? ' (selected)' : ''}</option>)}
                          </select>
                        </>
                      )}
                      {(!known || providers.length === 0) && (
                        <input
                          id={providers.length === 0 ? 'worker-model' : 'opencode-manual-model'}
                          aria-label="Model ID"
                          value={selectedNode.data.model}
                          placeholder="provider/model"
                          onChange={(e) => {
                            const nextModel = e.target.value;
                            const knownModel = catalogList.find((o) => o.id === nextModel);
                            const currentVariant = selectedNode.data.variant || '';
                            updateSelectedNode({
                              model: nextModel,
                              ...(knownModel && currentVariant && !knownModel.variants?.includes(currentVariant) ? { variant: '' } : {}),
                            });
                          }}
                        />
                      )}
                      {!known && providers.length > 0 && <p className="text-xs muted">Enter a full provider/model ID, or choose a discovered model.</p>}
                      {catalogList.length === 0 && !modelsLoading && <p className="text-xs muted">Model discovery unavailable — enter a provider/model ID manually.</p>}
                      {modelsError && <p className="text-xs text-danger">{modelsError}</p>}
                    </>
                  );
                })() : (() => {
                  const selectedMeta = adapterCatalog.find((a) => a.id === selectedNode.data.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedNode.data.type);
                  const options = modelCatalog[selectedNode.data.type] || [];
                  const inList = options.some((o) => o.id === selectedNode.data.model);
                  // An empty model (a draft) shows the list with a prompt, not the custom field.
                  const showCustom = customModelMode || options.length === 0 || (Boolean(selectedNode.data.model) && !inList);
                  const supportsEffort = Boolean(selectedMeta?.supportsEffort);
                  return (
                    <>
                      {options.length > 0 && !showCustom && (
                        <select
                          id="worker-model"
                          value={selectedNode.data.model}
                          onChange={(e) => {
                            if (e.target.value === '__custom') {
                              setCustomModelMode(true);
                              return;
                            }
                            setCustomModelMode(false);
                            const nextEntry = options.find((o) => o.id === e.target.value);
                            const currentEffort = (selectedNode.data.effort || '').toLowerCase();
                            const keepEffort = !supportsEffort
                              || !currentEffort
                              || (nextEntry?.efforts && nextEntry.efforts.includes(currentEffort));
                            updateSelectedNode(keepEffort ? { model: e.target.value } : { model: e.target.value, effort: '' });
                          }}
                        >
                          {!selectedNode.data.model && <option value="" disabled>Choose a model…</option>}
                          {options.map((o) => (
                            <option key={o.id} value={o.id}>
                              {o.label} ({o.id})
                            </option>
                          ))}
                          <option value="__custom">Custom ID…</option>
                        </select>
                      )}
                      {showCustom && (
                        <>
                          {options.length > 0 && (
                            <select
                              aria-label="Known models"
                              value="__custom"
                              onChange={(e) => {
                                if (e.target.value !== '__custom') {
                                  setCustomModelMode(false);
                                  const nextEntry = options.find((o) => o.id === e.target.value);
                                  const currentEffort = (selectedNode.data.effort || '').toLowerCase();
                                  const keepEffort = !supportsEffort
                                    || !currentEffort
                                    || (nextEntry?.efforts && nextEntry.efforts.includes(currentEffort));
                                  updateSelectedNode(keepEffort ? { model: e.target.value } : { model: e.target.value, effort: '' });
                                }
                              }}
                              style={{ marginBottom: 6 }}
                            >
                              <option value="__custom">Custom ID…</option>
                              {options.map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.label} ({o.id})
                                </option>
                              ))}
                            </select>
                          )}
                          <input
                            id="worker-model"
                            value={selectedNode.data.model}
                            placeholder={selectedMeta?.defaultModel ? `e.g. ${selectedMeta.defaultModel}` : 'Enter a model ID manually'}
                            onChange={(e) => updateSelectedNode({ model: e.target.value })}
                          />
                        </>
                      )}
                      {modelsError && <p className="text-xs text-danger">{modelsError}</p>}
                      {!modelsError && options.length === 0 && !modelsLoading && (
                        <p className="text-xs muted">Live list unavailable — enter a model ID manually.</p>
                      )}
                    </>
                  );
                })()}
              </div>

              {((adapterCatalog.find((a) => a.id === selectedNode.data.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedNode.data.type))?.supportsEffort) && (
                <div className="field-group">
                  <label htmlFor="worker-effort">Thinking level</label>
                  {(() => {
                    const selectedMeta = adapterCatalog.find((a) => a.id === selectedNode.data.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedNode.data.type);
                    const entry = (modelCatalog[selectedNode.data.type] || []).find((o) => o.id === selectedNode.data.model);
                    const levels = entry?.efforts && entry.efforts.length > 0 ? entry.efforts : selectedMeta?.effortLevels || [];
                    const defaultLevel = entry?.default_effort || selectedMeta?.defaultEffort || null;
                    return (
                      <select
                        id="worker-effort"
                        value={selectedNode.data.effort || ''}
                        onChange={(e) => updateSelectedNode({ effort: e.target.value })}
                      >
                        <option value="">{defaultLevel ? `Auto (model default: ${defaultLevel})` : `Auto (let ${selectedMeta?.label || 'the CLI'} decide)`}</option>
                        {levels.map((level) => (
                          <option key={level} value={level}>
                            {level}{level === defaultLevel ? ' (default)' : ''}
                          </option>
                        ))}
                      </select>
                    );
                  })()}
                </div>
              )}

              {((adapterCatalog.find((a) => a.id === selectedNode.data.type) || FALLBACK_ADAPTERS.find((a) => a.id === selectedNode.data.type))?.supportsVariant) && (
                <div className="field-group">
                  <label htmlFor="opencode-variant">Thinking level</label>
                  {(() => {
                    const model = (modelCatalog[selectedNode.data.type] || []).find((o) => o.id === selectedNode.data.model);
                    const variants = model?.variants || [];
                    const variant = selectedNode.data.variant || '';
                    const custom = opencodeCustomVariant || Boolean(variant && !variants.includes(variant));
                    return (
                      <>
                        <select
                          id="opencode-variant"
                          value={custom ? '__custom' : variant}
                          onChange={(e) => {
                            if (e.target.value === '__custom') {
                              setOpencodeCustomVariant(true);
                              return;
                            }
                            setOpencodeCustomVariant(false);
                            updateSelectedNode({ variant: e.target.value });
                          }}
                        >
                          <option value="">Auto</option>
                          {variants.map((level) => <option key={level} value={level}>{level}</option>)}
                          {(!model || custom) && <option value="__custom">Custom…</option>}
                        </select>
                        {custom && (
                          <input
                            aria-label="Custom thinking level"
                            value={variant}
                            placeholder="Variant name"
                            onChange={(e) => updateSelectedNode({ variant: e.target.value })}
                          />
                        )}
                      </>
                    );
                  })()}
                </div>
              )}

              <div className="field-group" data-section="instructions">
                <div className="field-header">
                  <label htmlFor="worker-instructions">Worker instructions</label>
                  <span className="muted text-xs">Prompt-guided behavior</span>
                </div>
                <ExpandableTextarea
                  id="worker-instructions"
                  rows={10}
                  className="code-font"
                  value={selectedNode.data.instructions}
                  onChange={(e) => updateSelectedNode({ instructions: e.target.value })}
                />
              </div>

              <div className="field-group" data-section="context">
                <div className="field-header">
                  <label htmlFor="worker-handoff-prompt">Handoff prompt</label>
                  <span className="muted text-xs">Plain language, auto-routed to JSON</span>
                </div>
                <ExpandableTextarea
                  id="worker-handoff-prompt"
                  rows={4}
                  className="code-font"
                  value={selectedNode.data.handoff_prompt ?? ''}
                  placeholder="Provide a handoff summary of the work done: what you completed and verified, key decisions and file paths, and anything the next worker needs to know. Keep it concise."
                  onChange={(e) => updateSelectedNode({ handoff_prompt: e.target.value })}
                />
                <label className="skill-checkbox-item">
                  <input
                    type="checkbox"
                    checked={selectedNode.data.handoff_enabled !== false}
                    onChange={(e) => updateSelectedNode({ handoff_enabled: e.target.checked })}
                  />
                  <div className="skill-item-info">
                    <span className="skill-item-name">Generate handoff</span>
                    <span className="skill-item-desc text-xs muted">When off, this worker is never asked for a handoff.</span>
                  </div>
                </label>
                {selectedNode.data.handoff_enabled === false &&
                  edges.some((e) => e.source === selectedNode.id && (e as Edge & WorkflowEdge).kind !== 'loop') && (
                    <p className="text-xs text-danger">
                      Handoff is off: the next worker will receive no predecessor handoff.
                    </p>
                  )}
                {selectedNode.data.handoff_enabled !== false &&
                  nodes.length > 1 &&
                  !edges.some((e) => e.source === selectedNode.id && (e as Edge & WorkflowEdge).kind !== 'loop') && (
                    <p className="text-xs muted">
                      Final worker: handoff is stored for later review, not forwarded.
                    </p>
                  )}
              </div>

              <div className="field-group" data-section="context">
                <div className="field-header">
                  <label htmlFor="worker-ending-prompt">Ending prompt</label>
                  <span className="muted text-xs">Injected at prompt end (CLI handoff guidance)</span>
                </div>
                <ExpandableTextarea
                  id="worker-ending-prompt"
                  rows={4}
                  className="code-font"
                  value={selectedNode.data.ending_prompt ?? ''}
                  placeholder={`When you have completed your work, run this command in your terminal:\nqueenctl handoff "<summary>"`}
                  onChange={(e) => updateSelectedNode({ ending_prompt: e.target.value })}
                />
              </div>

              <div className="field-group" data-section="skills">
                <div className="field-header">
                  <label>Assigned skills</label>
                  <div className="field-header-actions">
                    <button
                      type="button"
                      className="btn-link text-xs"
                      onClick={() => void handlePickFromFileManager()}
                      title="Open file manager to choose a skill"
                    >
                      <FiFolder style={{ marginRight: 4, verticalAlign: 'text-bottom' }} />
                      Choose…
                    </button>
                    <button
                      type="button"
                      className="btn-link text-xs"
                      onClick={() => setShowImportForm((prev) => !prev)}
                    >
                      {showImportForm ? 'Close' : '+ Import skill'}
                    </button>
                  </div>
                </div>

                {showImportForm && (
                  <form onSubmit={handleImportSkill} className="import-skill-form">
                    <span className="text-xs muted">Choose a local skill folder or enter its path:</span>
                    <div className="import-input-row">
                      <input
                        id="import-path"
                        placeholder="/path/to/skill-folder"
                        value={importPath}
                        onChange={(e) => setImportPath(e.target.value)}
                        disabled={importing}
                      />
                      <button
                        type="button"
                        className="btn-secondary btn-sm"
                        title="Open file manager to choose a skill"
                        onClick={() => void handlePickFromFileManager()}
                        disabled={importing}
                      >
                        <FiFolder /> Browse…
                      </button>
                      <button
                        type="submit"
                        className="btn-primary btn-sm"
                        disabled={importing}
                        title={importPath.trim() ? "Import from entered path" : "Open file manager to choose a skill"}
                      >
                        {importing ? 'Importing…' : 'Import'}
                      </button>
                      <input
                        type="file"
                        ref={fileInputRef}
                        // @ts-expect-error webkitdirectory is standard in browsers but not typed in React types
                        webkitdirectory=""
                        directory=""
                        style={{ display: 'none' }}
                        onChange={handleBrowserFolderUpload}
                      />
                    </div>
                    {importError && <p className="text-danger text-xs">{importError}</p>}
                  </form>
                )}

                {warehouseSkills.length === 0 ? (
                  <div className="empty-skills-notice">
                    <p className="muted text-xs">No skills imported into warehouse yet.</p>
                  </div>
                ) : (
                  <div className="skill-checkbox-list">
                    {warehouseSkills.map((sk) => {
                      const isAssigned = (selectedNode.data.skills || []).includes(sk.id);
                      return (
                        <label key={sk.id} className={`skill-checkbox-item ${isAssigned ? 'assigned' : ''}`}>
                          <input
                            type="checkbox"
                            checked={isAssigned}
                            onChange={(e) => {
                              const currentSkills = selectedNode.data.skills || [];
                              const nextSkills = e.target.checked
                                ? [...currentSkills, sk.id]
                                : currentSkills.filter((id) => id !== sk.id);
                              updateSelectedNode({ skills: nextSkills });
                            }}
                          />
                          <div className="skill-item-info">
                            <span className="skill-item-name">{sk.name}</span>
                            <span className="skill-item-desc text-xs muted">{sk.description}</span>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="info-card">
                <div className="info-row">
                  <span className="muted">Status</span>
                  <strong>{selectedNode.data.status || 'idle'}</strong>
                </div>
                {selectedNode.data.error && (
                  <div className="info-row text-danger">
                    <span className="muted">Error</span>
                    <span className="text-xs">{selectedNode.data.error}</span>
                  </div>
                )}
              </div>

              {selectedNode.data.handoff && (
                <details className="preview-details" open>
                  <summary className="preview-summary">Latest handoff output</summary>
                  <pre className="prompt-preview-block">
                    {typeof selectedNode.data.handoff === 'string'
                      ? selectedNode.data.handoff
                      : JSON.stringify(selectedNode.data.handoff, null, 2)}
                  </pre>
                </details>
              )}

              {selectedNode.data.result && (
                <details className="preview-details" open>
                  <summary className="preview-summary">Latest result</summary>
                  <pre className="prompt-preview-block">
                    {typeof selectedNode.data.result === 'string'
                      ? selectedNode.data.result
                      : JSON.stringify(selectedNode.data.result, null, 2)}
                  </pre>
                </details>
              )}
            </InspectorFields>
          </>
        ) : (
          <div className="inspector-content empty-inspector">
            <p className="muted">Select a worker on the canvas — or an after-run worker on the left — to configure its CLI, model ID, thinking level, ending prompt, skills, and instructions.</p>
          </div>
        )}
      </ResizablePanel>
      </div>

      {selectedLoop && <ModalBackdrop className="modal-backdrop" onClick={() => setSelectedLoopId(null)}>
        <section ref={loopDialogRef} className="modal-card repair-loop-dialog" aria-label="Configure repair loop" onClick={(event) => event.stopPropagation()}>
          <div className="modal-header"><h2>Repair loop</h2><button type="button" className="btn-icon-only" aria-label="Close loop editor" onClick={() => setSelectedLoopId(null)}><FiX /></button></div>
          <div className="modal-body">
            <p className="muted">{nodes.find((node) => node.id === selectedLoop.source)?.data.name} reviews, then sends repair findings to {nodes.find((node) => node.id === selectedLoop.target)?.data.name}.</p>
            <div className="field-group"><label htmlFor="loop-criteria">Acceptance criteria</label><ExpandableTextarea autoFocus id="loop-criteria" rows={6} value={selectedLoop.criteria || ''} onChange={(event) => updateLoop({ criteria: event.target.value })} /></div>
            <div className="field-group"><label htmlFor="loop-passes">Maximum total passes</label><input id="loop-passes" type="number" min={1} step={1} value={selectedLoop.max_passes ?? 3} onChange={(event) => updateLoop({ max_passes: Number(event.target.value) })} /><p className="text-xs muted">Includes the first pass. Completion ends the loop early.</p></div>
            <div className="field-group"><label htmlFor="loop-checks">Optional machine checks (JSON array)</label><ExpandableTextarea id="loop-checks" rows={6} value={loopChecksText} onChange={(event) => { setLoopChecksText(event.target.value); try { const checks = JSON.parse(event.target.value); if (!Array.isArray(checks)) throw new Error('Checks must be an array.'); updateLoop({ acceptance_checks: checks }); setLoopEditorError(null); } catch (error) { setLoopEditorError(error instanceof Error ? error.message : 'Invalid checks JSON.'); } }} /><p className="text-xs muted">Existing check types: required_text, forbidden_text, expected_files, forbidden_files, allowed_changed_paths, git_diff_clean, verification_command. Each entry uses id, type, and config.</p></div>
            {loopEditorError && <p role="alert" className="text-danger">{loopEditorError}</p>}
            <button type="button" className="btn-secondary" disabled={!!loopEditorError} onClick={() => setSelectedLoopId(null)}>Done</button>
            <button type="button" className="btn-secondary text-danger" onClick={() => { setEdges((current) => current.filter((edge) => edge.id !== selectedLoopId)); setSelectedLoopId(null); }}>Remove loop</button>
          </div>
        </section>
      </ModalBackdrop>}
      {transcriptNode && workflow && (
        <TranscriptDialog
          workflowId={workflow.id}
          node={transcriptNode}
          onClose={() => setTranscriptNode(null)}
        />
      )}

      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="node-context-menu"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="context-menu-header">
            {nodes.find((n) => n.id === contextMenu.nodeId)?.data.name || 'Worker'}
          </div>
          <div className="context-menu-divider" />
          <button
            type="button"
            className="context-menu-item"
            onClick={() => startRename(contextMenu.nodeId)}
          >
            <FiEdit2 />
            <span>Rename</span>
          </button>
          <button
            type="button"
            className="context-menu-item"
            onClick={() => duplicateWorker(contextMenu.nodeId)}
          >
            <FiCopy />
            <span>Duplicate</span>
          </button>
          <div className="context-menu-divider" />
          <button
            type="button"
            className="context-menu-item item-danger"
            onClick={() => {
              removeWorker(contextMenu.nodeId);
            }}
          >
            <FiTrash2 />
            <span>Delete</span>
          </button>
        </div>
      )}

      {library && (
        <LibraryDialog
          mode={library}
          adapters={adapterCatalog}
          existingNames={workflows.map((item) => item.name)}
          onClose={() => setLibrary(null)}
          onCreateWorkflow={(draft) => requestCreate(draft)}
          onAddWorker={(worker, placement) => {
            if (worker && placement === 'after-run') { addAfterRunWorker(worker); return; }
            addWorker(worker || undefined);
            setWorkerListTab('chain');
            updatePanel('inspector', { collapsed: false });
          }}
        />
      )}

      {renamingNode && (
        <ModalBackdrop className="modal-backdrop" onClick={() => setRenamingNode(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h4>Rename Worker</h4>
              <button
                type="button"
                className="btn-icon-only"
                onClick={() => setRenamingNode(null)}
                aria-label="Close"
              >
                <FiX />
              </button>
            </div>
            <form onSubmit={handleRenameSubmit}>
              <div className="modal-body">
                <label htmlFor="rename-input" className="control-label">
                  Worker Name
                </label>
                <input
                  id="rename-input"
                  autoFocus
                  value={renameInput}
                  onChange={(e) => setRenameInput(e.target.value)}
                  placeholder="Enter worker name"
                  onFocus={(e) => e.target.select()}
                />
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setRenamingNode(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={!renameInput.trim()}
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </ModalBackdrop>
      )}
      {pendingAction && (
        <ModalBackdrop className="modal-backdrop" onClick={() => setPendingAction(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} aria-label="Unsaved workflow changes">
            <div className="modal-header">
              <h4>Unsaved changes</h4>
              <button
                type="button"
                className="btn-icon-only"
                onClick={() => setPendingAction(null)}
                aria-label="Close"
              >
                <FiX />
              </button>
            </div>
            <div className="modal-body">
              <p className="muted text-xs">
                {pendingAction.type === 'switch'
                  ? 'The current tab has unsaved changes. Save them before switching, discard them, or stay here.'
                  : pendingAction.type === 'create'
                    ? 'The current tab has unsaved changes. Save them before creating a new workflow, discard them, or stay here.'
                    : 'This workflow has unsaved changes. Save them before deleting, discard them and continue deleting, or stay here.'}
              </p>
              {errorMessage && <p className="text-danger text-xs">{errorMessage}</p>}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setPendingAction(null)}
              >
                Stay
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleDirtyDiscard()}
                disabled={saving || actionBusy}
              >
                Discard
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={() => void handleDirtySave()}
                disabled={saving || actionBusy}
              >
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {confirmDeleteId && (
        <ModalBackdrop className="modal-backdrop" onClick={() => setConfirmDeleteId(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} aria-label="Delete workflow">
            <div className="modal-header">
              <h4>Delete workflow</h4>
              <button
                type="button"
                className="btn-icon-only"
                onClick={() => setConfirmDeleteId(null)}
                aria-label="Close"
              >
                <FiX />
              </button>
            </div>
            <div className="modal-body">
              <p className="muted text-xs">
                Delete workflow ‘{workflows.find((w) => w.id === confirmDeleteId)?.name || confirmDeleteId}’?
                Past runs keep their frozen workflow label. This cannot be undone.
              </p>
              {workflowActionError && <p className="text-danger text-xs">{workflowActionError}</p>}
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn-secondary"
                onClick={() => setConfirmDeleteId(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-primary btn-danger"
                onClick={() => void doDelete(confirmDeleteId)}
                disabled={actionBusy}
              >
                {actionBusy ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </ModalBackdrop>
      )}

      {renamingWorkflow && (
        <ModalBackdrop className="modal-backdrop" onClick={() => setRenamingWorkflow(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()} aria-label="Rename workflow">
            <div className="modal-header">
              <h4>Rename Workflow</h4>
              <button
                type="button"
                className="btn-icon-only"
                onClick={() => setRenamingWorkflow(null)}
                aria-label="Close"
              >
                <FiX />
              </button>
            </div>
            <form onSubmit={(e) => void submitRenameWorkflow(e)}>
              <div className="modal-body">
                <label htmlFor="rename-workflow-input" className="control-label">
                  Workflow Name
                </label>
                <input
                  id="rename-workflow-input"
                  autoFocus
                  value={renameWorkflowInput}
                  onChange={(e) => setRenameWorkflowInput(e.target.value)}
                  placeholder="Enter workflow name"
                  onFocus={(e) => e.target.select()}
                />
                {workflowActionError && <p className="text-danger text-xs">{workflowActionError}</p>}
              </div>
              <div className="modal-footer">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setRenamingWorkflow(null)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={!renameWorkflowInput.trim() || actionBusy}
                >
                  {actionBusy ? 'Renaming…' : 'Rename'}
                </button>
              </div>
            </form>
          </div>
        </ModalBackdrop>
      )}
    </div>
  );
};

interface TranscriptRun {
  execution_id?: string;
  pass?: number;
  job_id: string;
  name: string;
  adapter: string | null;
  model: string | null;
  status: string;
  job_status: string;
  created_at: string;
  available: boolean;
  result?: string | null;
  handoff?: string | null;
  error?: string | null;
}

interface TranscriptEvent {
  seq: number;
  at: string;
  kind: string;
  role: string;
  content: string;
  tool?: string;
  collapsed?: boolean;
  duration_ms?: number;
}

interface TranscriptData {
  job_id: string;
  name: string;
  adapter: string | null;
  model: string | null;
  status: string;
  job_status: string;
  events: TranscriptEvent[];
  next_after_seq: number;
  truncated: boolean;
  result?: string | null;
  handoff?: string | null;
}

const TranscriptDialog: React.FC<{
  workflowId: string;
  node: WorkerNodeConfig;
  onClose: () => void;
}> = ({ workflowId, node, onClose }) => {
  const [runs, setRuns] = useState<TranscriptRun[]>([]);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [selectedExecutionId, setSelectedExecutionId] = useState<string | null>(null);
  const [executionPrompt, setExecutionPrompt] = useState<string | null>(null);
  const [executionPromptError, setExecutionPromptError] = useState<string | null>(null);
  const [detail, setDetail] = useState<TranscriptData | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const requestRef = useRef(0);
  const historyRequestRef = useRef(0);
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const requestId = ++historyRequestRef.current;
    setRuns([]);
    setSelectedJobId(null);
    setSelectedExecutionId(null);
    setDetail(null);
    setHistoryError(null);
    setHistoryOffset(0);
    setHasMore(false);
    fetch(`/v1/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(node.id)}/transcripts?limit=50&offset=0`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Could not load transcript history.');
        if (requestId !== historyRequestRef.current) return;
        const history: TranscriptRun[] = Array.isArray(data.runs) ? data.runs : [];
        setRuns(history);
        setHasMore(Boolean(data.has_more));
        setHistoryOffset(Number(data.next_offset) || history.length);
        setSelectedJobId(history[0]?.job_id || null);
        setSelectedExecutionId(history[0]?.execution_id || null);
      })
      .catch((error) => {
        if (requestId === historyRequestRef.current) setHistoryError(error instanceof Error ? error.message : String(error));
      });
    return () => { historyRequestRef.current += 1; requestRef.current += 1; };
  }, [workflowId, node.id]);

  useEffect(() => {
    if (!selectedJobId) { setDetail(null); return; }
    const requestId = ++requestRef.current;
    let stopped = false;
    let cursor = 0;
    let timer: number | undefined;
    const selectedRun = runs.find((run) => run.job_id === selectedJobId && (run.execution_id || null) === selectedExecutionId);
    const load = async () => {
      if (stopped || requestId !== requestRef.current) return;
      const incremental = cursor > 0;
      try {
        let latestData: TranscriptData | null = null;
        const freshEvents: TranscriptEvent[] = [];
        for (let page = 0; page < 3; page += 1) {
          const query = new URLSearchParams({ after_seq: String(cursor), limit: '200' });
          if (selectedExecutionId) query.set('execution_id', selectedExecutionId);
          const response = await fetch(`/v1/jobs/${encodeURIComponent(selectedJobId)}/nodes/${encodeURIComponent(node.id)}/transcript?${query}`);
          const data = await response.json();
          if (!response.ok) {
            if (requestId === requestRef.current) setDetailError(data.error || 'Transcript is unavailable for this run.');
            if (!stopped && requestId === requestRef.current && ['queued', 'running'].includes(selectedRun?.job_status || '')) timer = window.setTimeout(() => void load(), 1000);
            return;
          }
          latestData = data as TranscriptData;
          const pageEvents: TranscriptEvent[] = Array.isArray(data.events) ? data.events : [];
          freshEvents.push(...pageEvents);
          const nextCursor = Number(data.next_after_seq) || cursor;
          if (nextCursor > cursor) cursor = nextCursor;
          if (pageEvents.length < 200 || nextCursor === 0) break;
        }
        if (stopped || requestId !== requestRef.current || !latestData) return;
        setDetail((previous) => {
          if (incremental && freshEvents.length === 0 && previous?.job_id === selectedJobId) return { ...latestData!, events: previous.events };
          const events = incremental && previous?.job_id === selectedJobId ? [...previous.events, ...freshEvents] : freshEvents;
          const unique = [...new Map(events.map((event) => [event.seq, event])).values()];
          return { ...latestData!, events: unique };
        });
        setDetailError(null);
        if (!stopped && requestId === requestRef.current && ['queued', 'running'].includes(latestData.job_status)) timer = window.setTimeout(() => void load(), 1000);
      } catch (error) {
        if (!stopped && requestId === requestRef.current) setDetailError(error instanceof Error ? error.message : String(error));
        if (!stopped && requestId === requestRef.current && ['queued', 'running'].includes(selectedRun?.job_status || '')) timer = window.setTimeout(() => void load(), 1000);
      }
    };
    setDetail(null);
    setDetailError(null);
    void load();
    return () => { stopped = true; if (timer !== undefined) window.clearTimeout(timer); requestRef.current += 1; };
  }, [selectedJobId, selectedExecutionId, node.id]);

  useEffect(() => {
    setExecutionPrompt(null); setExecutionPromptError(null);
    if (!selectedJobId || !selectedExecutionId) return;
    let cancelled = false;
    fetch(`/v1/jobs/${encodeURIComponent(selectedJobId)}/executions/${encodeURIComponent(selectedExecutionId)}`)
      .then(async (response) => { const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not load execution prompt.'); if (!cancelled) setExecutionPrompt(data.prompt || data.execution?.prompt || null); })
      .catch((error) => { if (!cancelled) setExecutionPromptError(error.message); });
    return () => { cancelled = true; };
  }, [selectedJobId, selectedExecutionId]);

  const loadOlder = async () => {
    if (loadingMore) return;
    const requestId = historyRequestRef.current;
    setLoadingMore(true);
    try {
      const response = await fetch(`/v1/workflows/${encodeURIComponent(workflowId)}/nodes/${encodeURIComponent(node.id)}/transcripts?limit=50&offset=${historyOffset}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not load older runs.');
      if (requestId !== historyRequestRef.current) return;
      const older: TranscriptRun[] = Array.isArray(data.runs) ? data.runs : [];
      setRuns((current) => [...current, ...older.filter((run) => !current.some((item) => item.job_id === run.job_id && item.execution_id === run.execution_id))]);
      setHasMore(Boolean(data.has_more));
      setHistoryOffset(Number(data.next_offset) || historyOffset + older.length);
    } catch (error) {
      if (requestId === historyRequestRef.current) setHistoryError(error instanceof Error ? error.message : String(error));
    } finally {
      if (requestId === historyRequestRef.current) setLoadingMore(false);
    }
  };

  const selectedRun = runs.find((run) => run.job_id === selectedJobId && (run.execution_id || null) === selectedExecutionId) || null;
  const events = detail?.events || [];

  return (
    <ModalBackdrop className="modal-backdrop" onClick={onClose}>
      <section ref={dialogRef} tabIndex={-1} className="modal-card transcript-dialog" aria-label={`${node.name} transcripts`} onClick={(event) => event.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h2>{node.name} transcript</h2>
            <p className="muted text-xs">Run history is scoped to this workflow and worker.</p>
          </div>
          <button type="button" className="btn-icon-only" aria-label="Close transcript" onClick={onClose}><FiX /></button>
        </div>
        <div className="modal-body transcript-body">
          <div className="transcript-toolbar">
            <label htmlFor="transcript-run-select">Run</label>
            <select id="transcript-run-select" value={selectedJobId ? `${selectedJobId}:${selectedExecutionId || ''}` : ''} onChange={(event) => { const run = runs.find((item) => `${item.job_id}:${item.execution_id || ''}` === event.target.value); setSelectedJobId(run?.job_id || null); setSelectedExecutionId(run?.execution_id || null); }}>
              {runs.length === 0 && <option value="">No runs found</option>}
              {runs.map((run) => (
                <option key={`${run.job_id}:${run.execution_id || ''}`} value={`${run.job_id}:${run.execution_id || ''}`}>
                  {new Date(run.created_at).toLocaleString()}{run.pass ? ` · pass ${run.pass}` : ''} · {run.status} · {run.model || run.adapter || 'Worker'}{run.available ? '' : ' · transcript unavailable'}
                </option>
              ))}
            </select>
            {selectedRun && <span className={`node-status-tag ${selectedRun.status}`}>{selectedRun.status}</span>}
          </div>
          {executionPrompt && <details><summary>Actual execution prompt</summary><pre className="prompt-preview-block">{executionPrompt}</pre></details>}
          {executionPromptError && <p role="alert" className="muted">{executionPromptError}</p>}
          {historyError && <p className="text-danger" role="alert">{historyError}</p>}
          {hasMore && <button type="button" className="btn-secondary transcript-older" disabled={loadingMore} onClick={() => void loadOlder()}>{loadingMore ? 'Loading…' : 'Load older runs'}</button>}
          {detailError && <p className="muted transcript-empty">{detailError}{selectedRun?.result ? ' The saved final result is shown below.' : ''}</p>}
          {detailError && selectedRun && (selectedRun.result || selectedRun.handoff || selectedRun.error) && (
            <div className="transcript-fallback">
              {selectedRun.result && <details open><summary>Saved result</summary><TranscriptMarkdown content={selectedRun.result} /></details>}
              {selectedRun.handoff && <details><summary>Saved handoff</summary><TranscriptMarkdown content={selectedRun.handoff} /></details>}
              {selectedRun.error && <details><summary>Saved error</summary><pre>{selectedRun.error}</pre></details>}
            </div>
          )}
          {detail && (
            <>
              <div className="transcript-run-meta">
                <span>{detail.name}</span><span>{detail.adapter || 'Unknown adapter'}</span><span>{detail.model || 'Unknown model'}</span><span>{detail.status}</span>
              </div>
              {events.length === 0 && <p className="muted transcript-empty">No transcript events were retained for this run.</p>}
              <div className="transcript-events" aria-live="polite">
                {events.map((event) => (
                  (() => {
                    const structured = event.kind === 'message' && event.role === 'assistant' ? parseStructuredResponse(event.content) : null;
                    return <article className={`transcript-event transcript-${event.kind}`} key={event.seq}>
                    <div className="transcript-event-heading">
                      <strong>{event.kind === 'reasoning' ? 'Thinking' : event.kind === 'activity' ? 'Activity' : event.kind === 'tool' ? event.tool || 'Tool' : event.kind === 'result' ? 'Final result' : event.kind === 'handoff' ? 'Handoff' : event.kind === 'truncated' ? 'Transcript limit' : event.kind === 'status' ? 'Status' : event.role === 'assistant' ? 'Assistant' : event.role}</strong>
                      <time dateTime={event.at}>{new Date(event.at).toLocaleTimeString()}</time>
                      {event.duration_ms !== undefined && <span>{event.duration_ms} ms</span>}
                    </div>
                    {event.kind === 'tool' || event.collapsed ? (
                      <details className="transcript-tool-details"><summary>{event.kind === 'tool' ? 'Show tool details' : 'Show content'}</summary><pre>{event.content}</pre></details>
                    ) : structured ? (
                      <details className="transcript-structured">
                        <summary>Structured response · {structured.status}</summary>
                        <div><strong>Result</strong><TranscriptMarkdown content={structured.result} /></div>
                        {structured.handoff && <div><strong>Handoff</strong><TranscriptMarkdown content={structured.handoff} /></div>}
                        <details className="transcript-raw"><summary>Raw event</summary><pre>{event.content}</pre></details>
                      </details>
                    ) : <TranscriptMarkdown content={event.content} />}
                  </article>;
                  })()
                ))}
              </div>
              {!events.some((event) => event.kind === 'reasoning') && (
                <p className="muted transcript-thinking-note">Thinking blocks are unavailable because this CLI emitted none for the run.</p>
              )}
              {detail.truncated && (
                <div className="transcript-fallback">
                  <p className="muted">Earlier transcript content was capped. The saved final output is retained below.</p>
                  {detail.result && <details open><summary>Saved result</summary><TranscriptMarkdown content={detail.result} /></details>}
                  {detail.handoff && <details><summary>Saved handoff</summary><TranscriptMarkdown content={detail.handoff} /></details>}
                </div>
              )}
            </>
          )}
          {!selectedJobId && !historyError && <p className="muted transcript-empty">This worker has no recorded runs yet.</p>}
        </div>
      </section>
    </ModalBackdrop>
  );
};

const inlineMarkdown = (text: string, keyPrefix: string) => text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g).map((part, index) => {
  const key = `${keyPrefix}-${index}`;
  if (part.startsWith('`') && part.endsWith('`')) return <code key={key}>{part.slice(1, -1)}</code>;
  if (part.startsWith('**') && part.endsWith('**')) return <strong key={key}>{part.slice(2, -2)}</strong>;
  if (part.startsWith('*') && part.endsWith('*')) return <em key={key}>{part.slice(1, -1)}</em>;
  return <React.Fragment key={key}>{part}</React.Fragment>;
});

function parseStructuredResponse(content: string): { status: 'completed' | 'blocked'; result: string; handoff: string | null } | null {
  try {
    const value = JSON.parse(content);
    if (!value || !['completed', 'blocked'].includes(value.status) || typeof value.result !== 'string') return null;
    return { status: value.status, result: value.result, handoff: typeof value.handoff === 'string' ? value.handoff : null };
  } catch { return null; }
}

export const TranscriptMarkdown: React.FC<{ content: string }> = ({ content }) => {
  const blocks: React.ReactNode[] = [];
  let paragraph: string[] = [];
  let list: string[] = [];
  let code: string[] | null = null;
  const flushParagraph = () => {
    if (paragraph.length) blocks.push(<p key={`p-${blocks.length}`}>{inlineMarkdown(paragraph.join(' '), `p-${blocks.length}`)}</p>);
    paragraph = [];
  };
  const flushList = () => {
    if (list.length) blocks.push(<ul key={`ul-${blocks.length}`}>{list.map((item, index) => <li key={index}>{inlineMarkdown(item, `li-${blocks.length}-${index}`)}</li>)}</ul>);
    list = [];
  };
  for (const line of String(content || '').split(/\r?\n/)) {
    if (line.trim().startsWith('```')) {
      flushParagraph(); flushList();
      if (code) { blocks.push(<pre key={`code-${blocks.length}`}><code>{code.join('\n')}</code></pre>); code = null; }
      else code = [];
    } else if (code) code.push(line);
    else if (!line.trim()) { flushParagraph(); flushList(); }
    else {
      const heading = /^(#{1,3})\s+(.+)$/.exec(line);
      const item = /^\s*(?:[-*+]\s+|\d+[.)]\s+)(.+)$/.exec(line);
      if (heading) {
        flushParagraph(); flushList();
        const title = inlineMarkdown(heading[2], `h-${blocks.length}`);
        const key = `h-${blocks.length}`;
        if (heading[1].length === 1) blocks.push(<h3 key={key}>{title}</h3>);
        else if (heading[1].length === 2) blocks.push(<h4 key={key}>{title}</h4>);
        else blocks.push(<h5 key={key}>{title}</h5>);
      } else if (item) { flushParagraph(); list.push(item[1]); }
      else { flushList(); paragraph.push(line.trim()); }
    }
  }
  if (code) blocks.push(<pre key={`code-${blocks.length}`}><code>{code.join('\n')}</code></pre>);
  flushParagraph(); flushList();
  return <div className="transcript-markdown">{blocks}</div>;
};
