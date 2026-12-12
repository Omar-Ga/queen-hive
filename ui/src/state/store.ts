// Shapes the UI reads from the Queen service. Every job is a room the Queen leads:
// she spawns workers into it, writes to them, and closes it.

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

export interface NodeExit {
  code: number | null;
  signal: string | null;
  timedOut?: boolean;
  stderr_bytes?: number | null;
}

// A worker in a job: its latest turn's outcome.
export interface NodeRun {
  id: string;
  name: string;
  type: string;
  model: string;
  effort?: string | null;
  variant?: string | null;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped';
  result: string | null;
  error: string | null;
  error_category?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
  exit?: NodeExit | null;
}

// One turn of one worker.
export interface NodeExecution {
  execution_id: string;
  node_id: string;
  placement?: string;
  sequence?: number;
  depth?: number;
  status: 'running' | 'succeeded' | 'failed';
  error?: string | null;
  error_category?: string | null;
  started_at?: string | null;
  finished_at?: string | null;
  usage?: { input: number; cached: number; output: number; turns: number };
}

export interface RunEvent {
  seq: number;
  node_id: string | null;
  type: string;
  at: string;
  payload: Record<string, unknown>;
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

// A job from a list carries `partial: true`: only what the run list shows. The
// full job comes from `GET /v1/jobs/<id>` or the live stream.
export interface Job {
  partial?: boolean;
  job_id: string;
  submission_id: string;
  project_root: string;
  work_order: string;
  status: 'queued' | 'running' | 'succeeded' | 'stopped' | 'failed' | 'canceled' | 'interrupted';
  activity: string;
  node_runs: NodeRun[];
  executions?: NodeExecution[];
  active_execution_id?: string | null;
  job_dir?: string;
  result?: string | null;
  error?: string | null;
  error_category?: string | null;
  queue_position?: number | null;
  wait_reason?: string | null;
  created_at: string;
  updated_at: string;
  last_event_seq?: number | null;
  usage?: { input: number; cached: number; output: number; turns: number };
  queen_room?: boolean;
  awaiting_queen?: { worker: string; report: string; since: string };
}

// The room: who is in it, what was said, and what each worker spent.
export interface RoomMessage {
  seq: number;
  at: string;
  kind: 'ask' | 'answer' | 'tell' | 'error';
  from_id: string;
  to_id: string | null;
  text: string;
  ask_id: string | null;
  delivered_at: string | null;
}

export interface RoomView {
  job_id: string;
  team: Array<{ id: string; name: string; type: string; model: string; summary?: string }>;
  messages: RoomMessage[];
  spend: { by_worker: Record<string, { work: number; turns: number }>; work: number };
}

// The Queen's saved workers (queenctl workers).
export interface SavedWorker {
  id: string;
  named: boolean;
  name: string;
  description: string;
  type: string;
  model: string;
  effort?: string;
  variant?: string;
  skills: string[];
  used: number;
  ok: number;
  last_used_at: string;
  archived_at?: string;
}
