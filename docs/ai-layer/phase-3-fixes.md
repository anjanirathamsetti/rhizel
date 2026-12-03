# Phase 3: Fixes

## Status

Planned. Depends on [Phase 2](phase-2-depth.md). Back to [README](README.md).

## Goal

Let the agent propose a fix and, with a person's approval, open a pull request.

## Scope

- A `propose_fix` node, then an approval gate (`interrupt_before`), then a PR step.
- A UI approve and decline endpoint that calls `resumeRun` with the decision.
- GitHub MCP write tools for simple fixes. When a fix must be built and tested, use a Claude Agent SDK sandbox instead.
- Only repositories whose source has `allowPullRequests` enabled.
- Run outcome `fix-suggested` before approval and `pr-opened` (with `prUrl`) after.
- Audit entries for approvals, declines and opened PRs.

## Builds on

| Phase 0 piece | Path |
|---|---|
| `awaiting_approval` status and "Needs approval" UI | `rhizel/frontend/src/features/ai/components/run-meta.tsx`, `run-detail-page.tsx` |
| Pause and resume | `resumeRun`, `awaitApproval` in `rhizel/backend/src/repositories/ai-worker-repository.ts` |
| Gate convention (`approval`, `approval_prompt`) and resume handling | `rhizel/ai/rhizel_ai/agents/base.py`, `rhizel/ai/rhizel_ai/worker.py` |
| Checkpoints survive the pause | `rhizel/ai/rhizel_ai/runtime/checkpointer.py` |
| Tool guard (allowlist, repository scope) | `rhizel/ai/rhizel_ai/runtime/guard.py` |
| `allowPullRequests` on repository sources | `RepositorySource` in `packages/shared/src/api-types.ts` |
| `prUrl` on completion | `RunResult` in `rhizel/backend/src/repositories/ai-worker-repository.ts` |

## Done when

- A run pauses as "Needs approval" with the proposed change shown, and a member can approve or decline it in the UI.
- Approval resumes the run on any worker and opens a PR only on a repository with `allowPullRequests`.
- Decline ends the run without any write.
- Write tools are unreachable at every earlier step (guard allowlist test).

## Open questions

- Can Bifrost hide write tools per virtual key, or must the guard be the only barrier?
- Simple fix through MCP or sandbox: what rule decides?
- Which role may approve (member or admin)?
- Does `interrupt()` need to be revisited once production runs Python 3.12 or newer?
