import React from 'react';
import { Handle, Position, useStore, type NodeProps } from '@xyflow/react';
import { FiAlertCircle, FiCheckCircle, FiClock, FiCpu, FiLoader, FiTrash2 } from 'react-icons/fi';
import type { WorkerNodeData } from '../../state/store';

export const WorkerNode: React.FC<NodeProps> = ({ id, data, selected }) => {
  const node = data as unknown as WorkerNodeData;
  const zoom = useStore((state) => state.transform[2]);
  const textScale = Math.min(1.5, Math.max(1, .85 / zoom));
  const icon = node.status === 'running'
    ? <FiLoader className="spinner-icon" size={15} />
    : node.status === 'succeeded'
      ? <FiCheckCircle className="checkmark-icon" size={15} />
      : node.status === 'failed'
        ? <FiAlertCircle style={{ color: 'var(--accent-rose)' }} size={15} />
        : node.status === 'pending' ? <FiClock size={15} /> : <FiCpu size={15} />;

  return (
    <div className={`worker-node-card ${selected ? 'selected' : ''} ${node.status || 'idle'}`} style={{ '--node-text-scale': textScale } as React.CSSProperties}>
      <Handle type="target" position={Position.Left} id="input" style={{ left: -7, top: '50%', transform: 'translateY(-50%)' }} />
      <div className="worker-node-header">
        <div
          className="worker-node-title"
          onDoubleClick={(e) => {
            e.stopPropagation();
            node.onSelect?.(id);
          }}
          title={node.onSelect ? "Double-click to open worker settings" : undefined}
        >
          <span>{icon}</span>
          <span>{node.name || 'Worker'}</span>
        </div>
        <div className="worker-node-actions">
          <span className="node-status-tag">{node.status || 'idle'}</span>
          {typeof node.onDelete === 'function' && (
            <button
              type="button"
              className="worker-node-delete"
              title="Delete worker"
              aria-label="Delete worker"
              onClick={(e) => {
                e.stopPropagation();
                node.onDelete?.(id);
              }}
            >
              <FiTrash2 size={13} />
            </button>
          )}
        </div>
      </div>
      <div className="worker-node-body">
        <div className="node-badge-row">
          <span className={`node-pill ${node.type === 'codex' ? 'codex-pill' : node.type === 'opencode' ? 'opencode-pill' : node.type === 'claude' ? 'claude-pill' : 'agy-pill'}`}>
            {node.type === 'codex' ? 'Codex' : node.type === 'opencode' ? 'OpenCode' : node.type === 'claude' ? 'Claude Code' : node.type === 'agy' ? 'AGY' : node.type}
          </span>
          {Array.isArray(node.skills) && node.skills.length > 0 && (
            <span className="node-pill skills-pill">
              {node.skills.length} skill{node.skills.length > 1 ? 's' : ''}
            </span>
          )}
        </div>
        <div className="node-meta-line">
          <span>Model</span>
          {node.model ? <code title={node.model}>{node.model}</code> : <code className="node-model-missing">choose a model</code>}
        </div>
        {node.modelNote === 'unknown' && <span className="node-warning" title="This CLI does not list this model. Check the spelling; custom models still run.">Model not in the CLI's list</span>}
        {(node.type === 'codex' || node.type === 'opencode' || node.type === 'claude') && (
          <div className="node-meta-line">
            <span>Thinking</span>
            <code>{node.effort?.trim() || node.variant?.trim() || 'auto'}</code>
          </div>
        )}
        <span className={`job-status node-live-status ${node.status || 'idle'}`}>{node.status || 'idle'}</span>
        {node.result && (
          <div className="node-summary-box">
            {typeof node.result === 'string' ? node.result.slice(0, 100) : JSON.stringify(node.result).slice(0, 100)}
          </div>
        )}
      </div>
      <Handle type="source" position={Position.Right} id="output" style={{ right: -7, top: '50%', transform: 'translateY(-50%)' }} />
    </div>
  );
};
