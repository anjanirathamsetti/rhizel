"""Wire models for the backend's internal API. Must match ``rhizel/ai/contract/examples`` (tested on both sides).

Field names are camelCase on the wire and snake_case in Python. Unknown fields are rejected, so a
backend change that isn't mirrored here fails the contract tests instead of being silently dropped.
"""

from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel


class Wire(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")

    def wire(self) -> dict[str, Any]:
        return self.model_dump(by_alias=True, exclude_none=True)


RunStatus = Literal["queued", "running", "awaiting_approval", "succeeded", "failed", "cancelled"]
RunOutcome = Literal["root-cause", "fix-suggested", "pr-opened", "no-cause"]


class TriggeredBy(Wire):
    id: Optional[str] = None
    name: str


class DecisionRequest(Wire):
    approve: bool
    reason: Optional[str] = None


class ResumePayload(Wire):
    approve: bool
    reason: Optional[str] = None
    by: TriggeredBy


class AgentRun(Wire):
    id: str
    agent: str
    trigger: str
    triggered_by: Optional[TriggeredBy] = None
    application: Optional[str] = None
    trace_id: Optional[str] = None
    subject_type: str
    subject_id: str
    subject_label: str
    status: RunStatus
    outcome: Optional[RunOutcome] = None
    summary: Optional[str] = None
    confidence: Optional[float] = None
    pr_url: Optional[str] = None
    tool_calls: int
    error: Optional[str] = None
    created_at: int
    started_at: Optional[int] = None
    finished_at: Optional[int] = None
    duration_ms: Optional[int] = None


class Job(Wire):
    run: AgentRun
    attempt: int
    lease_until: int
    graph_version: Optional[str] = None
    #: the person's decision when a paused run was approved; passed to the graph as Command(resume=...)
    resume: Any = None


class ClaimRequest(Wire):
    agents: list[str]
    wait_seconds: Optional[float] = None


class ClaimResponse(Wire):
    job: Job


class StepRequest(Wire):
    tool: str
    input: Any = None
    output: Optional[str] = None
    duration_ms: Optional[float] = None


class UsageEntry(Wire):
    node: str
    provider: str
    model: str
    input_tokens: int = Field(ge=0)
    output_tokens: int = Field(ge=0)
    cache_read_tokens: Optional[int] = Field(default=None, ge=0)
    cache_write_tokens: Optional[int] = Field(default=None, ge=0)
    latency_ms: Optional[float] = Field(default=None, ge=0)
    cost_usd: Optional[float] = Field(default=None, ge=0)


class UsageRequest(Wire):
    entries: list[UsageEntry]


class CompleteRequest(Wire):
    outcome: RunOutcome
    summary: Optional[str] = None
    confidence: Optional[float] = Field(default=None, ge=0, le=1)
    pr_url: Optional[str] = None
    graph_version: Optional[str] = None


class FailRequest(Wire):
    error: str
    retryable: Optional[bool] = None


class CheckpointPut(Wire):
    checkpoint_ns: str = ""
    checkpoint_id: str
    parent_checkpoint_id: Optional[str] = None
    type: str
    checkpoint: str  # base64
    metadata: dict[str, Any] = Field(default_factory=dict)


class CheckpointWrite(Wire):
    task_id: str
    task_path: str = ""
    idx: int
    channel: str
    type: str
    value: str  # base64


class CheckpointWritesRequest(Wire):
    checkpoint_ns: str = ""
    checkpoint_id: str
    writes: list[CheckpointWrite]


class StoredCheckpoint(Wire):
    thread_id: str
    checkpoint_ns: str
    checkpoint_id: str
    parent_checkpoint_id: Optional[str] = None
    type: str
    checkpoint: str
    metadata: dict[str, Any]
    created_at: int
    pending_writes: Optional[list[CheckpointWrite]] = None


class CheckpointGetResponse(Wire):
    checkpoint: StoredCheckpoint


# ------------------------------------------------------------------ evidence


class SpanError(Wire):
    name: str
    message: str
    status: Optional[int] = None


class SpanLog(Wire):
    level: str
    message: str
    data: Any = None


class OutboundDigest(Wire):
    method: str
    host: str
    path: str
    status_code: Optional[int] = None


class CollapsedDigest(Wire):
    count: int
    errors: int


class SpanDigest(Wire):
    id: str
    name: str
    kind: str
    status: str
    duration_ms: float
    depth: int
    args: Any = None
    result: Any = None
    error: Optional[SpanError] = None
    logs: Optional[list[SpanLog]] = None
    outbound: Optional[OutboundDigest] = None
    collapsed: Optional[CollapsedDigest] = None


class StackFrame(Wire):
    fn: Optional[str] = None
    file: str
    line: Optional[int] = None
    column: Optional[int] = None


class Subject(Wire):
    type: str
    id: str
    label: str


class ErrorGroupDigest(Wire):
    id: str
    name: str
    message: str
    span_name: str
    status: Optional[int] = None
    count: int
    traces: int
    users: int
    first_seen: int
    last_seen: int
    routes: list[str]


class HttpDigest(Wire):
    method: str
    route: Optional[str] = None
    path: str
    status_code: Optional[int] = None


class SdkDigest(Wire):
    language: str
    name: str
    version: Optional[str] = None


class TraceDigest(Wire):
    id: str
    name: str
    kind: str
    start_time: int
    duration_ms: float
    status: str
    http: Optional[HttpDigest] = None
    sdk: Optional[SdkDigest] = None
    span_count: int
    truncated: Optional[bool] = None
    failing_span_id: Optional[str] = None
    path: list[SpanDigest]
    around: list[SpanDigest]
    outbound: list[SpanDigest]


class Comparison(Wire):
    trace_id: str
    duration_ms: float
    path: list[SpanDigest]


class ApiRef(Wire):
    name: str
    base_url: str
    docs_url: str


class RunbookRef(Wire):
    title: str
    url: str


class EvidenceSource(Wire):
    project: str
    type: str
    repo: Optional[str] = None
    branch: Optional[str] = None
    paths: Optional[list[str]] = None
    allow_pull_requests: Optional[bool] = None
    api: Optional[ApiRef] = None
    runbook: Optional[RunbookRef] = None


class EvidencePack(Wire):
    version: int
    built_at: int
    subject: Subject
    application: str
    environment: Optional[str] = None
    fingerprint: str
    error_group: Optional[ErrorGroupDigest] = None
    trace: Optional[TraceDigest] = None
    stack: list[StackFrame]
    comparison: Optional[Comparison] = None
    sources: list[EvidenceSource]
    notes: list[str]
    tokens: int

    @property
    def repos(self) -> list[str]:
        return [s.repo for s in self.sources if s.repo]

    @property
    def pr_sources(self) -> list[EvidenceSource]:
        return [s for s in self.sources if s.repo and s.allow_pull_requests]


class EvidenceResponse(Wire):
    pack: EvidencePack


class TraceHit(Wire):
    id: str
    start_time: int
    duration_ms: float
    status: str
    method: Optional[str] = None
    route: Optional[str] = None
    status_code: Optional[int] = None
    span_count: int
    error_count: int
    errors: list[str]


class TracesResponse(Wire):
    traces: list[TraceHit]


class TraceResponse(Wire):
    trace: TraceDigest
    stack: list[StackFrame]
    notes: list[str]
    tokens: int


# ------------------------------------------------------------------ findings


class FindingKey(Wire):
    agent: str
    application: str
    fingerprint: str
    commit_sha: str = ""
    graph_version: str
    prompt_version: str


class FindingPut(FindingKey):
    cause: dict[str, Any]
    confidence: Optional[float] = Field(default=None, ge=0, le=1)
    ttl_hours: Optional[float] = Field(default=None, gt=0, le=24 * 90)


class Finding(FindingKey):
    id: str
    cause: dict[str, Any]
    confidence: Optional[float] = None
    run_id: Optional[str] = None
    created_at: int
    expires_at: int


class FindingResponse(Wire):
    finding: Finding


# ------------------------------------------------------------------ agent settings


class AgentLimits(Wire):
    max_tool_calls: int
    max_minutes: int
    max_runs_per_day: int


class PullRequestSettings(Wire):
    branch_prefix: str
    reviewers: str = ""
    labels: str = ""
    draft: bool = True


class AgentSettings(Wire):
    enabled: bool
    #: tool ids from the Agents settings page (snake_case ids, not field names)
    tools: dict[str, bool]
    autonomy: Literal["report", "suggest-fix", "draft-pr"]
    require_approval: bool
    limits: AgentLimits
    pull_requests: Optional[PullRequestSettings] = None


class AgentConfigResponse(Wire):
    agent: AgentSettings
