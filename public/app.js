const terminalStatuses = new Set(['succeeded', 'failed', 'needs_user_action', 'cancelled']);
const health = document.querySelector('.health');
const healthLabel = document.querySelector('#health-label');
const form = document.querySelector('#work-order-form');
const submitButton = document.querySelector('#submit-button');
const formMessage = document.querySelector('#form-message');
const jobCard = document.querySelector('#job-card');
const jobStatus = document.querySelector('#job-status');
const jobId = document.querySelector('#job-id');
const result = document.querySelector('#result');

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...options.headers },
  });
  const value = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
  if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
  return value;
}

function text(element, value) {
  element.textContent = value == null ? '' : String(value);
  return element;
}

function resultSection(title, values, renderItem = (item) => String(item)) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const section = document.createElement('section');
  section.className = 'result-section';
  section.append(text(document.createElement('h3'), title));
  const list = document.createElement('ul');
  for (const value of values) {
    const item = document.createElement('li');
    item.className = 'evidence-item';
    item.append(text(document.createElement('span'), renderItem(value)));
    list.append(item);
  }
  section.append(list);
  return section;
}

function renderResult(value) {
  result.replaceChildren();
  const summary = document.createElement('section');
  summary.className = 'result-section';
  summary.append(text(document.createElement('h3'), 'Summary'));
  summary.append(text(document.createElement('p'), value.summary || 'No summary returned.'));
  result.append(summary);

  const sections = [
    resultSection('Evidence', value.evidence, (item) => `${item.path}${item.line ? `:${item.line}` : ''} — ${item.claim}`),
    resultSection('Validation', value.validation, (item) => `${item.status}: ${item.command || 'Worker validation'} — ${item.summary}`),
    resultSection('Warnings', value.warnings),
    resultSection('Unresolved questions', value.unresolved_questions),
    resultSection('Artifacts', value.artifacts),
  ];
  for (const section of sections) if (section) result.append(section);
  if (value.error) {
    const error = document.createElement('section');
    error.className = 'result-section error';
    error.append(text(document.createElement('h3'), `Failure: ${value.error.code || 'UNKNOWN'}`));
    error.append(text(document.createElement('p'), value.error.message || value.summary));
    result.append(error);
  }
}

async function poll(id) {
  const value = await api(`/v1/jobs/${encodeURIComponent(id)}`);
  text(jobStatus, value.status.replaceAll('_', ' '));
  jobStatus.className = `status ${value.status}`;
  if (terminalStatuses.has(value.status)) {
    submitButton.disabled = false;
    renderResult(value);
    return;
  }
  window.setTimeout(() => poll(id).catch(showPollingFailure), 500);
}

function showPollingFailure(error) {
  submitButton.disabled = false;
  text(jobStatus, 'Connection lost');
  jobStatus.className = 'status failed';
  result.replaceChildren(text(document.createElement('p'), error.message));
}

function value(id) {
  return document.querySelector(`#${id}`).value.trim();
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  submitButton.disabled = true;
  text(formMessage, '');
  const workOrder = `## Objective\n\n${value('objective')}\n\n## Acceptance Criteria\n\n${value('acceptance')}\n\n## Constraints\n\n${value('constraints')}\n\n## Context / Artifacts\n\n${value('context')}\n`;
  try {
    const accepted = await api('/v1/gui/jobs', { method: 'POST', body: JSON.stringify({ work_order: workOrder }) });
    window.localStorage.setItem('queenctl.lastJobId', accepted.job_id);
    jobCard.classList.remove('hidden');
    text(jobId, accepted.job_id);
    text(jobStatus, 'Queued');
    jobStatus.className = 'status';
    result.replaceChildren();
    jobCard.scrollIntoView({ block: 'start' });
    await poll(accepted.job_id);
  } catch (error) {
    submitButton.disabled = false;
    text(formMessage, error.message);
  }
});

Promise.all([api('/v1/health'), api('/v1/gui/context')])
  .then(([, context]) => {
    health.classList.add('ready');
    text(healthLabel, 'Service ready');
    text(document.querySelector('#project-root'), context.project_root);
    text(document.querySelector('#workflow-title'), context.workflow.name);
    text(document.querySelector('#workflow-detail'), `Version ${context.workflow.version} · ${context.workflow.nodes[0].profile} · read only`);
    const previousJobId = window.localStorage.getItem('queenctl.lastJobId');
    if (previousJobId) {
      jobCard.classList.remove('hidden');
      text(jobId, previousJobId);
      poll(previousJobId).catch(showPollingFailure);
    }
  })
  .catch((error) => {
    health.classList.add('failed');
    text(healthLabel, error.message);
    form.querySelectorAll('textarea, button').forEach((element) => { element.disabled = true; });
  });
