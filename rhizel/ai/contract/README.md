# Worker ↔ backend contract

Example payloads for the internal API (`/api/internal/ai/*`) that the Python worker and the TypeScript
backend must both accept. They are the single source of truth for the wire shapes:

- `rhizel/backend/test/ai-worker.test.ts` runs every request through the backend validators and checks
  that real responses have the same fields as the response examples.
- `rhizel/ai/tests/test_contract.py` parses every example into the worker's Pydantic models, which
  reject unknown fields.

Change a shape in all three places together: the backend (types and validators), these examples and
`rhizel_ai/contract.py`. CI fails if one side drifts.

| Endpoint                                                                          | Request                          | Response                                                   |
| --------------------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------- |
| `POST jobs/claim`                                                                 | `claim-request.json`             | `claim-response.json` (or 204)                             |
| `POST runs/{id}/steps`                                                            | `step-request.json`              | `{ ok }`                                                   |
| `POST runs/{id}/usage`                                                            | `usage-request.json`             | `{ ok }`                                                   |
| `POST runs/{id}/complete`                                                         | `complete-request.json`          | `{ ok }`                                                   |
| `POST runs/{id}/fail`                                                             | `fail-request.json`              | `{ status }`                                               |
| `PUT checkpoints/{thread}`                                                        | `checkpoint-put-request.json`    | `{ ok }`                                                   |
| `POST checkpoints/{thread}/writes`                                                | `checkpoint-writes-request.json` | `{ ok }`                                                   |
| `GET checkpoints/{thread}`                                                        | —                                | `checkpoint-get-response.json` (or 404)                    |
| `GET runs/{id}/evidence?maxTokens=`                                               | —                                | `evidence-response.json`                                   |
| `PUT runs/{id}/finding`                                                           | `finding-put-request.json`       | `finding-get-response.json`                                |
| `GET findings?agent&application&fingerprint&commitSha&graphVersion&promptVersion` | —                                | `finding-get-response.json` (or 404)                       |
| `GET runs/{id}/traces?route&method&status&from&to&limit`                          | —                                | `traces-response.json`                                     |
| `GET runs/{id}/traces/{traceId}`                                                  | —                                | `trace-response.json` (or 404 for other applications)      |
| `GET agent-config`                                                                | —                                | `agent-config-response.json`                               |
| `POST /api/ai/runs/{id}/decision` (public, member+)                               | `decision-request.json`          | `{ run }` (queues `resume-payload.json` into `job.resume`) |

Values inside `args`, `result`, log `data` and a finding's `cause` are free-form JSON and are not
part of the field check.

Every request carries `Authorization: Bearer $RHIZEL_AI_SERVICE_TOKEN` and `X-Rhizel-Worker: <id>`.
A 409 means the worker no longer holds the run and must stop working on it.
