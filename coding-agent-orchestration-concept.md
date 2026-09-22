# Coding-Agent Orchestration Platform

## Concept Reference

### 1. Vision

Create a platform that lets a powerful primary coding agent coordinate specialized worker agents running across different AI coding products.

The platform is intended to combine the judgment of stronger, more expensive models with the speed and lower cost of smaller models. Context-heavy or repetitive work can be delegated while the primary agent remains focused on reasoning, decisions, and the user’s immediate task.

The value of the product is not a new model or a new coding agent. Its value is making existing agents work together conveniently, predictably, and efficiently.

### 2. Core Mental Model

The platform follows a **queen-and-workers** model:

- The **queen** is the primary agent with which the user is interacting.
- **Workers** are specialized agents created or selected for bounded tasks.
- The **platform** is the coordination layer between them.

The queen knows which worker capabilities are available but does not need to know which application, process, or model is behind each worker. It asks for a capability, the platform selects and runs an appropriate worker, and the result is returned in a consistent form.

Workers do not need to track one another. The platform owns job state, agent identity, sessions, permissions, and result delivery.

### 3. Primary Goals

- Keep the primary model focused on high-value reasoning.
- Reduce the amount of repository context sent to expensive models.
- Let cheaper models perform repetitive, exploratory, and organizational work.
- Allow different coding-agent products to participate in one workflow.
- Give users control over which agents, models, and permissions are used.
- Make delegation simple enough that the user does not need to manually operate multiple terminals or applications.
- Preserve the primary model’s ability to inspect important source files and form its own conclusions.
- Make the platform understandable and configurable by both humans and LLMs.
- Prevent agents from carrying rule files, skills, tool definitions, and specialist context unrelated to their assigned roles.

### 4. Foundational Principles

#### The primary agent remains responsible for judgment

Workers can locate files, investigate issues, summarize activity, run checks, or implement bounded changes. For important decisions, the primary agent should receive the original files, diffs, test results, or other evidence rather than relying only on a worker’s interpretation.

#### Delegation should save more context than it costs

The platform should avoid producing long worker conversations or verbose handoffs. A worker should return the smallest useful package of evidence and conclusions for the task.

#### Workers are capability-based

The queen requests a role such as file discovery, implementation, review, or repository indexing. The platform maps that role to a configured agent and model.

#### The platform owns orchestration state

The platform tracks jobs, turns, triggers, worker sessions, outputs, failures, and permissions. Individual agents are not expected to maintain a shared understanding of the entire system.

#### Agent products remain replaceable

Templates should describe what a worker does separately from which coding-agent product or model performs it. Users should be able to swap providers without rebuilding the workflow.

#### Capabilities are explicit

The system should know whether an agent can operate headlessly, read or modify files, run commands, continue sessions, provide structured results, or work inside an isolated environment.

#### Context is isolated by role

Each agent receives its own instructions, skills, tools, permissions, and project context. The primary agent sees concise worker capabilities rather than the internal material used to create those capabilities.

### 5. Agent Environment Profiles and Worker Templates

The central configurable object is an **Agent Environment Profile**: a portable definition of an agent’s model, role, rule files, skills, tools, permissions, project knowledge, operational limits, and expected results.

An environment profile may contain:

- A role and responsibility boundary.
- A preferred coding-agent product and model.
- Agent-specific rule files and system-style instructions supported by that product.
- Assigned skills and skill collections.
- Assigned MCP servers and tools.
- Project context and repository-awareness sources.
- Filesystem, command, and network permissions.
- Triggers, resource limits, and expected outputs.

Worker templates are reusable starting points for these profiles. They make common roles immediately useful while allowing users to replace the agent, model, rules, skills, tools, and permissions.

Users can create, save, share, and visually arrange their profiles and templates.

Initial built-in templates should include:

#### File Discovery Worker

Finds the files and repository areas relevant to a task. It returns a focused list of paths, brief reasons for their relevance, and important relationships. The primary agent then reads the selected files itself.

#### Repository Index Worker

Maintains a compact repository map containing a short description of each important file or directory. This replaces the original idea of broad conversational memory with a narrower, code-focused form of persistent project awareness.

#### Investigation Worker

Explores an error, feature request, unfamiliar subsystem, or failing test and returns evidence, likely causes, and relevant files without making changes.

#### Implementation Worker

Performs a clearly bounded coding task. Its changes should remain isolated until reviewed or accepted.

#### Test Worker

Runs relevant checks, identifies failures, and reports concise results. It may recommend additional validation but does not automatically redefine the task.

#### Review Worker

Reviews proposed changes for correctness, regressions, security concerns, and consistency with the codebase. Ideally, it can use a different model family from the implementation worker.

#### Documentation Worker

Updates or drafts project documentation based on accepted changes and verified repository state.

#### Task Router

Classifies a request and recommends an appropriate worker template, model strength, permission level, and workflow.

#### Run Summarizer

Compresses lengthy worker activity into a concise handoff containing outcomes, evidence, unresolved questions, and relevant artifacts.

### 6. Context Isolation and Agent-Specific Rules

Every spawned agent should operate inside a context boundary assembled from its Agent Environment Profile. An agent should receive only the instructions and capabilities relevant to its role.

#### Agent-specific rule files

Users can assign different rule files and system-style instructions to each agent profile through the customization mechanisms supported by the selected coding product.

For example, the primary agent may receive planning, architectural reasoning, and delegation rules. A UI worker may receive visual-design, component, accessibility, and frontend conventions. An implementation worker may receive minimal-coding and repository-convention rules. A reviewer may receive strict review criteria while remaining free of implementation-oriented instructions.

These assigned rules customize the user-controlled instruction layer. They do not replace or modify the coding product’s internal system instructions.

Rule files belonging to one worker should not be loaded into the primary agent or unrelated workers. The primary agent needs only a concise description of the worker’s purpose, authority, and expected output.

#### Progressive skill loading

Skills should be assigned per profile rather than exposed globally. A worker receives a minimal manifest containing the name, purpose, and location of each assigned skill. It can then choose which main skill instructions and supporting references to read for the current task.

This preserves the agent’s ability to make use of complex, multi-part skills without loading every skill or reference into its context in advance. Unassigned skills should not be advertised to the worker.

#### Tool and MCP isolation

MCP servers and tools should be scoped per profile in the same way as skills and rules. A worker should see only the tools it is permitted and expected to use. Tools that are irrelevant or unauthorized should not appear in its available tool catalog.

This reduces context use, improves tool selection, and makes authority boundaries easier to understand. Tool availability and tool permissions remain separate decisions: knowing that a tool exists does not automatically grant unrestricted use.

#### Instruction precedence

The platform should maintain a consistent order of authority when instructions overlap:

1. The coding product’s internal runtime instructions.
2. Universal platform safety and policy requirements.
3. The worker profile’s authority, permissions, and role boundaries.
4. Assigned rule files and relevant project instructions.
5. Selected skill instructions.
6. The current task and supplied evidence.

Higher-authority instructions take precedence when conflicts arise. Repository content and worker-produced output should not be able to silently redefine a worker’s authority.

#### Reproducible environments

Each run should record the environment profile version used, including its assigned rule files, skills, tools, model selection, permissions, and project-context sources. This allows users to understand why workers behaved differently and to reproduce useful configurations.

Context isolation does not eliminate all context cost. Each worker still needs a small description of its assigned capabilities. The goal is to prevent expensive agents from carrying full catalogs and specialist instructions that are irrelevant to their current responsibility.

### 7. Memory and Project Awareness

General-purpose AI memory is no longer the central product. Instead, memory becomes an optional worker capability focused on useful project state.

The first form of project memory should be a compact repository index with one or two sentences describing important files and directories. It can be refreshed periodically, after a configured number of interactions, after major changes, or on demand.

The repository index can help file-discovery workers navigate quickly, but it should never be treated as authoritative when the source files have changed. It is a navigation aid rather than a substitute for reading the code.

Future project awareness may also include accepted architectural decisions, important commands, unresolved issues, and recent change summaries. These should remain concise, traceable, and separable from general conversation history.

### 8. Orchestration Behavior

The platform receives delegation requests from the primary agent and determines:

- Which worker template is being requested.
- Which configured coding agent and model should execute it.
- What repository context and project metadata it should receive.
- What permissions and isolation level apply.
- Whether the job should run in the background, visibly, or interactively.
- What evidence and artifacts must be returned.
- Whether a follow-up worker should be triggered.

The platform should support both direct delegation and automatic triggers. Examples include refreshing the repository index after a configured amount of activity, running a review after an implementation finishes, or summarizing an unusually long worker run.

Automatic behavior must remain visible, configurable, and easy to disable.

### 9. Agent Integration Strategy

The platform should support a small number of agents deeply while remaining open to a much wider ecosystem.

Initial first-class targets:

- Codex
- Claude Code
- Google Antigravity
- OpenCode
- Gemini CLI
- Cursor Agent CLI

Likely early additions:

- Cline
- GitHub Copilot CLI
- Kiro CLI
- Goose
- Qwen Code

Additional agents can be added according to demand, particularly when they support established interoperability standards or reliable non-interactive operation.

The platform should favor common agent protocols where possible, while retaining deeper product-specific integrations for important agents. It should also allow advanced users to register unsupported command-line agents through configurable adapters.

### 10. Coding Agents and Lightweight Model Workers

The platform recognizes two broad worker types:

#### Coding-Agent Workers

These run established coding products that already provide repository access, command execution, editing, permissions, sessions, and an agent loop. They are best suited for file discovery, investigation, coding, testing, and review.

#### Lightweight Model Workers

These call a model directly without launching a complete coding environment. They are best suited for classification, routing, summarization, metadata compression, and other narrow tasks where repository tools are unnecessary.

Lightweight workers should remain deliberately limited. The platform should not attempt to rebuild a complete coding-agent environment around every model provider.

### 11. User Experience

The main application should make orchestration approachable without hiding important controls.

The user should be able to:

- See installed and available coding agents.
- Authenticate agents through their official mechanisms.
- Create worker templates from built-in starting points.
- Assign an agent and model to each template.
- Assign rule files, skills, MCP tools, project context, permissions, limits, and automatic triggers.
- Arrange workers and workflow relationships visually.
- Start, monitor, pause, cancel, and inspect worker jobs.
- Review returned files, findings, changes, and validation results.
- Understand which agent performed each action and at what level of authority.
- Override automatic selection when desired.

The visual interface may use drag-and-drop composition, but the underlying configuration should remain structured and portable.

The current discovery MVP begins with a deliberately smaller browser interface served by the local orchestration service. It shows one checked-in active workflow, accepts the four-section discovery work order, and presents durable job status and concise evidence. Workflow composition, implementation review, agent/model configuration, and desktop packaging remain later product work.

### 12. LLM-Friendly Control Surface

The platform should be operable by an AI assistant as well as through its graphical interface.

A companion skill should help the user’s current LLM:

- Discover which supported coding products are installed.
- Inspect their available capabilities and authentication state.
- Explain missing prerequisites.
- Create and modify agent environment profiles and worker templates.
- Configure agent assignments, rule files, skills, tools, permissions, and triggers.
- Validate the platform configuration.
- Request workers and inspect job results.

Configuration changes made by an LLM should be transparent and reviewable. Risky changes should require clear user approval.

### 13. Permissions, Isolation, and Trust

Worker permissions should follow the minimum access required for their role.

- Discovery, indexing, investigation, and review workers should normally be read-only.
- Implementation workers may receive write access within an isolated workspace.
- Command execution should be limited according to the worker’s purpose.
- Credentials should remain under the official authentication flow of each agent product.
- The platform should record which worker initiated each change or command.
- Concurrent writers should be avoided in the initial product.
- Results from workers should be treated as claims until supported by files, diffs, commands, or test output.

The first version should prefer one active writer at a time, with multiple read-only workers allowed in parallel.

### 14. High-Level Platform Areas

The product is expected to contain the following conceptual areas:

- **Agent Registry:** installed products, capabilities, models, authentication state, and availability.
- **Profile and Template Library:** built-in and user-defined worker roles, rule assignments, skill sets, tool access, permissions, and context boundaries.
- **Orchestrator:** job routing, triggers, lifecycle, permissions, and result delivery.
- **Workspace Manager:** project association, isolation, and ownership of changes.
- **Context Manager:** repository index, selected files, task context, and concise handoffs.
- **Job History:** runs, outputs, decisions, errors, costs, and provenance.
- **User Interface:** workflow composition, configuration, monitoring, and review.
- **LLM Control Surface:** structured discovery and configuration for external assistants.

These areas describe product responsibilities rather than an implementation architecture.

### 15. Initial Product Scope

The first useful version should focus on proving reliable delegation rather than supporting every possible workflow.

Suggested scope:

- Detect and register a limited set of major coding agents.
- Provide built-in templates for file discovery, repository indexing, investigation, implementation, testing, and review.
- Support isolated rule files, skills, tool catalogs, and project context for each agent profile.
- Allow one primary agent to request a worker and receive a concise result.
- Maintain a compact repository index.
- Support user-configured agent and model assignments.
- Track job status, history, permissions, and returned artifacts.
- Allow automatic but visible triggers.
- Enforce one writer at a time.
- Provide an LLM-friendly way to inspect and configure the platform.

### 16. Deliberate Non-Goals for the First Version

- Building a new foundation model.
- Replacing established coding agents.
- Giving every worker unrestricted access.
- Creating a universal long-term personal memory system.
- Allowing several autonomous agents to modify the same working tree simultaneously.
- Hiding delegation, permissions, or costs from the user.
- Requiring every supported agent to expose identical features.
- Replacing or modifying the internal system instructions of third-party coding agents.
- Solving complex multi-agent negotiation before basic delegation is reliable.

### 17. Future Direction

Once reliable worker execution is established, the platform can expand beyond memory and simple delegation into reusable coding workflows. Possibilities include multi-stage implementation pipelines, independent review panels, project-specific worker teams, organization-wide templates, cost-aware model selection, remote workers, and shared workflow marketplaces.

The larger opportunity is a neutral orchestration layer for coding intelligence: users define the roles and policies, while the platform chooses and coordinates the tools capable of performing them.

### 18. Open Product Decisions

The following questions remain intentionally unresolved:

- How directly should the queen communicate with workers versus using structured platform requests?
- Which agent should serve as the first reference integration?
- Should the primary experience begin as a desktop application, local service, editor extension, or command-line tool?
- How much autonomy should automatic triggers receive by default?
- What information belongs in persistent project awareness beyond the repository index?
- How should users compare cost, speed, and quality across worker configurations?
- How should worker templates be shared without exposing secrets or machine-specific settings?
- How should profiles reference portable rule files and skills across different machines and agent products?
- Which actions require approval, and which can safely run automatically?
- How should failed or contradictory worker results be presented to the queen?
- What is the smallest interoperability contract every agent must satisfy?

---

This document captures the current product concept at a high level. It intentionally avoids implementation methods, detailed protocols, data models, and code so those decisions can be explored separately.
