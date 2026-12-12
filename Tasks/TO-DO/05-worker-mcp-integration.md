# 05 — Give workers scoped MCP access

## Goal

Allow a workflow to assign external tools and context to a specific worker while retaining reproducibility, clear authority, and observable tool use.

## Dependencies

Implement after plan 01 provides durable run events and plan 03 provides adapter capabilities. Use plan 04 to verify outcomes when MCP tools make consequential changes.

## Plan

1. Choose one real MCP use case and one adapter with supported native MCP configuration. Prove a single-worker end-to-end path before designing a general MCP host inside Queen. Check the supported protocol/version and CLI behavior at implementation time.
2. Store MCP server assignments and allowed capabilities in each worker's authoritative manifest, then snapshot the effective assignment per job. Keep credentials in a protected external store or environment reference; never put secret values in the manifest, work order, job snapshot, prompt, event log, or UI response.
3. Have the adapter materialize its native per-run MCP configuration from that snapshot. Fail before starting the worker when a required server or credential is unavailable. Do not expose an unassigned server to another worker.
4. Record connection status and normalized tool-call metadata—server, tool, start/end, outcome, and safe error summary—when the CLI exposes it. Do not save tool arguments or results by default; provide deliberate, redacted diagnostics when needed.
5. Define permission boundaries for read-only and mutating tools, local versus remote servers, and user approval where a real side effect requires it. Document that a model or CLI with broad filesystem/network access may bypass prompt-level MCP assignment; stronger isolation requires process-level controls.

## Acceptance criteria

- A worker sees only its assigned MCP servers in the generated run configuration; assignments are stable after submission even if the canvas changes.
- A missing server or credential fails visibly before worker execution, without leaking a secret.
- The run timeline identifies MCP connection and tool failures separately from model failures when the adapter provides that telemetry.
- One real integration test proves the selected tool works; a second worker without the assignment cannot access it through Queen's generated configuration.
- No claim of hard security isolation is made until the process boundary actually enforces it.

## Verification

- Add fake-CLI tests for snapshotting, scoping, missing credentials, redaction, and event reporting.
- Run `npm test` and `npm run build`; run one real, minimal MCP smoke test in a disposable target only after the provider/configuration is selected.

