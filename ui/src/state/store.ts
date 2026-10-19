export interface WarehouseSkill {
  id: string;
  name: string;
  description: string;
  imported_at: string;
  path: string;
  skill_md_path?: string;
}

export interface AdapterMeta {
  id: string;
  label: string;
  cli: string;
  // Who makes the CLI, shown in pickers; empty shows nothing.
  origin?: string;
  install?: string;
  signIn?: string;
  defaultModel: string;
  modelFormat: 'any' | 'provider/model';
  supportsEffort: boolean;
  effortLevels: string[];
  defaultEffort: string | null;
  supportsVariant: boolean;
  modelPicker: 'list+custom' | 'provider-search';
}

export interface WorkerNodeConfig {
  id: string;
  name: string;
  type: string;
  model: string;
  effort?: string;
  variant?: string;
  instructions: string;
  ending_prompt?: string;
  handoff_prompt?: string;
  handoff_enabled?: boolean;
  required?: boolean;
  context_sources?: string[];
  skills?: string[];
  position?: { x: number; y: number };
}

export interface WorkflowEdge {
  kind?: "loop";
  criteria?: string;
  max_passes?: number;
  acceptance_checks?: AcceptanceCheck[];
  id: string;
  source: string;
  target: string;
}

export interface AfterRunWorkerConfig extends WorkerNodeConfig {
  interval: number;
}

export interface AfterRunRun {
  id: string;
  name: string;
  type: string;
  model: string;
  interval: number;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'uncertain';
  reason?: string | null;
  result: string | null;
  error: string | null;
  error_category?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  exit?: NodeExit | null;
  usage?: NodeUsage | null;
}

export interface WorkflowDef {
  id: string;
  name: string;
  version: number;
  active: boolean;
  nodes: WorkerNodeConfig[];
  edges: WorkflowEdge[];
  before_run?: WorkerNodeConfig | null;
  after_run?: AfterRunWorkerConfig[];
}

export interface NodeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
  provider?: string;
  model?: string;
  session_id?: string;
  scope?: 'per-request' | 'cumulative' | 'unknown';
  source?: string;
  trusted?: boolean;
  complete?: boolean;
  identity_consistent?: boolean;
  provider_cost_usd?: number;
  request_usage?: Array<{
    input_tokens?: number;
    output_tokens?: number;
    cached_input_tokens?: number;
    cache_read_tokens?: number;
    cache_write_tokens?: number;
    reasoning_tokens?: number;
    provider?: string;
    model?: string;
    provider_cost_usd?: number;
    sample_id?: string;
  }>;
}

export interface NodeExit {
  code: number | null;
  signal: string | null;
  timeout: boolean;
  stderr_bytes?: number | null;
}

export interface NodeRun {
  reason?: string;
  id: string;
  name: string;
  type: string;
  model: string;
  effort?: string | null;
  variant?: string | null;
  skills?: string[];
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
  result: string | null;
  handoff: string | null;
  error: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  exit?: NodeExit | null;
  error_category?: string | null;
  usage?: NodeUsage | null;
}

export interface RunEvent {
  seq: number;
  node_id: string | null;
  type: string;
  at: string;
  payload: Record<string, unknown>;
}

export interface AcceptanceCheck {
  id: string;
  type: 'required_text' | 'forbidden_text' | 'expected_files' | 'forbidden_files' 
       | 'allowed_changed_paths' | 'git_diff_clean' | 'verification_command';
  config: Record<string, unknown>;
}

export interface AcceptanceResult {
  check_id: string;
  check_type: string;
  status: 'passed' | 'failed' | 'unknown';
  expected: unknown;
  actual: unknown;
  evidence: string;
  timestamp: string;
  baseline_captured: boolean;
}

export interface RunSummaryNode {
  id: string;
  name: string;
  adapter: string;
  model: string;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  error_category: string | null;
  usage: NodeUsage | null;
  exit?: NodeExit | null;
  handoff_present: boolean;
}

export interface RunSummary {
  job_id: string;
  submission_id: string;
  project_root: string;
  status: string;
  activity: string;
  queue_ms: number | null;
  queue_position?: number | null;
  wait_reason?: string | null;
  created_at: string;
  updated_at: string;
  error: string | null;
  error_category: string | null;
  nodes: RunSummaryNode[];
  last_event_seq: number | null;
  acceptance_status: string;
  acceptance_results: AcceptanceResult[] | null;
}

export interface DispatcherSnapshot {
  max_active_jobs: number;
  active_jobs: string[];
  active_targets: Record<string, string>;
  queued: Array<{ job_id: string; position: number; project_root: string; wait_reason: string }>;
}

export interface AdapterHealth {
  executable: boolean;
  discovery: {
    checked: boolean;
    ok: boolean | null;
    models: number | null;
    checked_at: string | null;
    error: string | null;
  };
}

export interface ServiceHealth {
  status: string;
  service?: { ready: boolean };
  adapters?: Record<string, AdapterHealth>;
  note?: string;
}

export interface WorkerNodeData {
  id: string;
  name: string;
  type: string;
  model: string;
  effort?: string;
  variant?: string;
  instructions: string;
  ending_prompt?: string;
  handoff_prompt?: string;
  handoff_enabled?: boolean;
  context_sources?: string[];
  skills?: string[];
  status: 'idle' | 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
  result?: string | null;
  handoff?: string | null;
  error?: string | null;
  onDelete?: (id: string) => void;
  onRename?: (id: string) => void;
  onSelect?: (id: string) => void;
  // Shown on the card: no model yet (a draft), or a model the CLI does not list.
  modelNote?: 'missing' | 'unknown';
}

export interface NodeExecution extends NodeRun {
  placement?: 'chain' | 'before-run';
  decision?: 'continue' | 'stop' | null;
  staged_decision?: 'continue' | 'stop' | null;
  staged_report?: string | null;
  execution_id: string;
  node_id: string;
  pass: number;
  session_id?: string | null;
  resumed_from_session_id?: string | null;
  session_usage?: NodeUsage | null;
  paths?: Record<string, string>;
  inputs?: Array<{ execution_id: string; node_id: string; purpose?: string; path: string }>;
}

export interface Job {
  job_id: string;
  submission_id: string;
  project_root: string;
  work_order: string;
  status: 'queued' | 'running' | 'succeeded' | 'stopped' | 'failed' | 'canceled' | 'interrupted';
  activity: string;
  node_runs: NodeRun[];
  before_run?: (Partial<NodeExecution> & { skipped_at_submission?: boolean }) | null;
  executions?: NodeExecution[];
  active_execution_id?: string | null;
  workspace_path?: string;
  loop?: { status?: string; pass?: number; max_passes?: number; rounds?: Array<Record<string, any>>; criteria?: string; latest_findings?: string } | null;
  rounds?: Array<Record<string, any>>;
  nodes: Record<string, NodeRun | any>;
  workflow_id?: string | null;
  workflow_name?: string | null;
  run_coder?: boolean;
  handoff?: string | null;
  result?: string | null;
  error?: string | null;
  queue_position?: number | null;
  wait_reason?: string | null;
  created_at: string;
  updated_at: string;
  last_event_seq?: number | null;
  acceptance_status?: string;
  acceptance_results?: AcceptanceResult[] | null;
  after_run_runs?: AfterRunRun[] | null;
  after_run_warnings?: string[] | null;
}
