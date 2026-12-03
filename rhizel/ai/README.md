# Rhizel AI worker

Python service that runs Rhizel's agents (RCA first) as [LangGraph](https://github.com/langchain-ai/langgraph)
graphs. It claims runs from the Rhizel backend, executes them, streams each step back (live on the
Agents page) and records the result. It never touches the database: everything goes through the
backend's internal API (`/api/internal/ai/*`), including LangGraph checkpoints.

```
Backend (TS) ──internal API──► worker ──► Bifrost LLM gateway (Claude)
  agent_runs = job queue          │  └──► Bifrost MCP gateway (GitHub, Atlassian, Postgres)
  ai_checkpoints, ai_usage …      └─ LangGraph graphs + shared runtime
```

## Run it locally

```bash
cd rhizel/ai
python3 -m venv .venv
.venv/bin/pip install -e ../../sdks/python-tracer -e ".[test]"
.venv/bin/python -m pytest -q
```

Point it at a Rhizel server started with `RHIZEL_AI_SERVICE_TOKEN` set to the same value:

```bash
RHIZEL_URL=http://localhost:4300 RHIZEL_AI_SERVICE_TOKEN=… .venv/bin/python -m rhizel_ai          # until Ctrl-C
RHIZEL_URL=http://localhost:4300 RHIZEL_AI_SERVICE_TOKEN=… .venv/bin/python -m rhizel_ai --once   # one run
```

Python 3.10+ works; production images should use 3.12+.

## Settings

| Variable                                                         | Default                                                      |                                                                                                                                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RHIZEL_URL`                                                     | `http://localhost:4300`                                      | Backend base URL                                                                                                                                                             |
| `RHIZEL_AI_SERVICE_TOKEN`                                        | – (required)                                                 | Same value as the backend's                                                                                                                                                  |
| `RHIZEL_WORKER_ID`                                               | `<host>-<pid>`                                               | Lock holder name shown on runs                                                                                                                                               |
| `RHIZEL_WORKER_AGENTS`                                           | `rca`                                                        | Comma-separated agents this worker runs                                                                                                                                      |
| `RHIZEL_WORKER_CONCURRENCY`                                      | `2`                                                          | Runs at once per process                                                                                                                                                     |
| `RHIZEL_WORKER_POLL_SECONDS` / `RHIZEL_WORKER_HEARTBEAT_SECONDS` | `20` / `15`                                                  | Long-poll wait; lease heartbeat                                                                                                                                              |
| `BIFROST_BASE_URL` / `BIFROST_VIRTUAL_KEY`                       | –                                                            | LLM gateway and the environment's service-user key                                                                                                                           |
| `BIFROST_MCP_URL` / `BIFROST_VK_HEADER`                          | – / `Authorization`                                          | MCP gateway and the header carrying the key                                                                                                                                  |
| `RHIZEL_MODEL_SMALL` / `_MID` / `_LARGE`                         | `claude-haiku-5-5` / `claude-sonnet-5-5` / `claude-opus-5-5` | Model per tier, as the gateway names them                                                                                                                                    |
| `RHIZEL_PRICE_SMALL` / `_MID` / `_LARGE`                         | –                                                            | USD per million tokens, `input,output[,cache_read,cache_write]`. Unset: tokens are recorded, cost is not                                                                     |
| `RHIZEL_MCP_TOOL_NAMES`                                          | GitHub MCP names                                             | Gateway tool names per settings tool id, e.g. `read_file=get_file_contents,blame=` (alternatives with `\|`). A code-server prefix such as `github-` is matched automatically |
| `RHIZEL_MCP_CODE_SERVERS`                                        | `github`                                                     | Comma-separated gateway servers whose tools may answer code reads. The same tool name on any other server is never loaded                                                    |

## Layout

| Path                                  | What                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rhizel_ai/worker.py`                 | Claim → run graph → complete loop, heartbeats, crash resume, approvals                                                                                                    |
| `rhizel_ai/client.py` / `contract.py` | Internal API client and wire models                                                                                                                                       |
| `rhizel_ai/runtime/`                  | `checkpointer` (API-backed), `providers` (Bifrost + prompt caching), `llm` (every model call: usage, cost, budget), `guard` (tool checks), `budget`, `redact`, `reporter` |
| `rhizel_ai/tools/`                    | `mcp` (Bifrost gateway), `catalog` (settings tool ids → gateway tool names), `rhizel` (trace search and call trees)                                                       |
| `rhizel_ai/agents/`                   | `registry.py` and one package per agent (`rca/`: graph, prompts, schemas, summary rendering)                                                                              |
| `rhizel_ai/evals/`                    | Eval harness and runner, the in-memory backend and scripted models (also used by the tests)                                                                               |
| `evals/cases/`                        | Eval cases (`evals/build_cases.py` writes the seed set)                                                                                                                   |
| `contract/examples/`                  | Payloads both the backend and the worker test against                                                                                                                     |

## RCA agent

`load_evidence → dedupe → triage → investigate → synthesize → save → [propose_fix → approval_gate → open_pr] → finalize`,
with early exits when there is no evidence, when the same error was answered before (no model call), or
when triage finds the evidence already explains the failure. When a `fix-suggested` finding carries a
valid unified `fix_diff` (at most 3 files and 80 changed lines against files read during `investigate`),
`open_pull_request` is enabled in **Settings → Agents**, and the target repository source has
`allowPullRequests` enabled, `propose_fix` builds the proposal and pauses before `approval_gate` as
`awaiting_approval`. A member or admin can approve (running `open_pr` and completing as `pr-opened`) or
decline (completing as `fix-suggested` with zero writes).

The Bifrost gateway exposes every tool of every server to the virtual key, writes included, so the
worker does all the restricting:

- Only tools mapped from an id enabled in settings are loaded; the model never sees the rest, and a call
  to any other name is refused as an unknown tool.
- A gateway tool matches only by its exact name or `<code server><separator><name>` for the servers in
  `RHIZEL_MCP_CODE_SERVERS`, so `gitlab-get_file_contents` or `postgres-execute_sql` never match.
- `select()` (used by `investigate`) refuses every tool whose name looks like a write, even if a mapping
  points at it.
- `select_write()` (used only inside `open_pr` after human approval) maps `open_pull_request` to
  `create_branch`, `create_or_update_file`, `push_files` and `create_pull_request` (overrideable via
  `RHIZEL_MCP_TOOL_NAMES`), while still refusing destructive writes (`merge`, `delete`, `force`, `close`…).
- The guard requires an `owner`/`repo` on code tools and checks it against the application's sources
  (and `allowPullRequests` + configured base/fix branches + approved file paths for PR writes), adds
  `repo:` qualifiers to code searches, checks the tool-call budget, scrubs and trims every result, and
  audits every call.

Bump `PROMPT_VERSION` in `agents/rca/prompts.py` whenever prompt text
changes and `GRAPH_VERSION` in `graph.py` when nodes or state change.

## Evals

```bash
.venv/bin/python -m rhizel_ai.evals                    # scripted models: free, what CI runs
.venv/bin/python -m rhizel_ai.evals --models bifrost   # real models through Bifrost (costs money)
```

Prints pass/fail per case plus accuracy, cost per run, cache-hit rate and latency; `--out` writes the
full results as JSON (`evals/results/` is git-ignored), `--min-accuracy` fails the command below a bar.
Scripted runs only prove the plumbing and the grading: their answers are scripted, and their cost uses
placeholder prices. Code reads in evals come from each case's files, never from real repositories.

## Writing a graph

- State holds JSON-safe values only (references and compact findings), so checkpoints stay small.
- Each node may return a `note`; the worker shows it as the step's output.
- Approval gates: compile with `interrupt_before=[gate]` and set `approval_prompt` before it. The run
  pauses as _Needs approval_; the person's decision arrives in `approval` when it resumes.
- Bump the agent's `graph_version` when nodes or state change: in-flight runs from an older version
  start over instead of resuming an incompatible checkpoint.
