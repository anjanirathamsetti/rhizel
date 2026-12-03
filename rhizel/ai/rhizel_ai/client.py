"""HTTP client for the backend's internal API (``/api/internal/ai``). The worker's only way to read or write Rhizel data."""

from __future__ import annotations

import asyncio
import logging
from typing import Any, Optional
from urllib.parse import quote

import httpx

from .contract import (
    AgentConfigResponse,
    AgentSettings,
    CheckpointGetResponse,
    CheckpointPut,
    CheckpointWritesRequest,
    ClaimRequest,
    ClaimResponse,
    CompleteRequest,
    EvidencePack,
    EvidenceResponse,
    FailRequest,
    Finding,
    FindingKey,
    FindingPut,
    FindingResponse,
    Job,
    StepRequest,
    StoredCheckpoint,
    TraceHit,
    TraceResponse,
    TracesResponse,
    UsageEntry,
    UsageRequest,
)

log = logging.getLogger("rhizel_ai.client")


class ApiError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(f"{status}: {message}")
        self.status = status


class LeaseLost(ApiError):
    """The backend gave this run to another worker (or it finished). Stop working on it immediately."""


def _seg(v: str) -> str:
    return quote(v, safe="")


class InternalApi:
    def __init__(
        self,
        base_url: str,
        service_token: str,
        worker_id: str,
        *,
        transport: Optional[httpx.AsyncBaseTransport] = None,
        timeout: float = 30.0,
        retries: int = 2,
    ):
        if not service_token:
            raise ValueError("RHIZEL_AI_SERVICE_TOKEN is required")
        self._retries = retries
        self._http = httpx.AsyncClient(
            base_url=f"{base_url.rstrip('/')}/api/internal/ai",
            headers={"Authorization": f"Bearer {service_token}", "X-Rhizel-Worker": worker_id},
            timeout=timeout,
            transport=transport,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _request(self, method: str, path: str, *, json: Any = None, params: Any = None, timeout: Optional[float] = None) -> httpx.Response:
        attempt = 0
        while True:
            try:
                kwargs: dict[str, Any] = {"json": json, "params": params}
                if timeout is not None:
                    kwargs["timeout"] = timeout
                res = await self._http.request(method, path, **kwargs)
            except httpx.TransportError as e:
                if attempt >= self._retries:
                    raise ApiError(0, f"backend unreachable: {e}") from e
            else:
                if res.status_code < 500 or attempt >= self._retries:
                    return self._check(res)
            attempt += 1
            await asyncio.sleep(0.5 * 2**attempt)

    @staticmethod
    def _check(res: httpx.Response) -> httpx.Response:
        if res.status_code < 400:
            return res
        try:
            message = res.json().get("error", res.text)
        except ValueError:
            message = res.text
        if res.status_code == 409:
            raise LeaseLost(409, message)
        raise ApiError(res.status_code, message)

    # ------------------------------------------------------------------ queue

    async def claim(self, agents: list[str], wait_seconds: float = 0) -> Optional[Job]:
        body = ClaimRequest(agents=agents, wait_seconds=wait_seconds).wire()
        res = await self._request("POST", "/jobs/claim", json=body, timeout=wait_seconds + 15)
        if res.status_code == 204:
            return None
        return ClaimResponse.model_validate(res.json()).job

    async def heartbeat(self, run_id: str) -> int:
        res = await self._request("POST", f"/runs/{_seg(run_id)}/heartbeat")
        return int(res.json()["leaseUntil"])

    async def add_step(self, run_id: str, step: StepRequest) -> None:
        await self._request("POST", f"/runs/{_seg(run_id)}/steps", json=step.wire())

    async def record_usage(self, run_id: str, entries: list[UsageEntry]) -> None:
        if entries:
            await self._request("POST", f"/runs/{_seg(run_id)}/usage", json=UsageRequest(entries=entries).wire())

    async def complete(self, run_id: str, result: CompleteRequest) -> None:
        await self._request("POST", f"/runs/{_seg(run_id)}/complete", json=result.wire())

    async def fail(self, run_id: str, error: str, retryable: bool = False) -> str:
        res = await self._request("POST", f"/runs/{_seg(run_id)}/fail", json=FailRequest(error=error, retryable=retryable).wire())
        return str(res.json()["status"])

    async def await_approval(self, run_id: str, summary: Optional[str] = None) -> None:
        await self._request("POST", f"/runs/{_seg(run_id)}/await-approval", json={"summary": summary} if summary else {})

    # ------------------------------------------------------------ checkpoints

    async def get_checkpoint(self, thread_id: str, ns: str = "", checkpoint_id: Optional[str] = None) -> Optional[StoredCheckpoint]:
        params = {"ns": ns, **({"id": checkpoint_id} if checkpoint_id else {})}
        try:
            res = await self._request("GET", f"/checkpoints/{_seg(thread_id)}", params=params)
        except ApiError as e:
            if e.status == 404:
                return None
            raise
        return CheckpointGetResponse.model_validate(res.json()).checkpoint

    async def list_checkpoints(
        self, thread_id: str, ns: Optional[str] = None, before: Optional[str] = None, limit: Optional[int] = None
    ) -> list[StoredCheckpoint]:
        params = {k: v for k, v in {"ns": ns, "before": before, "limit": limit}.items() if v is not None}
        res = await self._request("GET", f"/checkpoints/{_seg(thread_id)}/list", params=params)
        return [StoredCheckpoint.model_validate(c) for c in res.json()["checkpoints"]]

    async def put_checkpoint(self, thread_id: str, checkpoint: CheckpointPut) -> None:
        await self._request("PUT", f"/checkpoints/{_seg(thread_id)}", json=checkpoint.wire())

    async def put_writes(self, thread_id: str, writes: CheckpointWritesRequest) -> None:
        await self._request("POST", f"/checkpoints/{_seg(thread_id)}/writes", json=writes.wire())

    async def delete_thread(self, thread_id: str) -> None:
        await self._request("DELETE", f"/checkpoints/{_seg(thread_id)}")

    # --------------------------------------------------------------- evidence

    async def get_evidence(self, run_id: str, max_tokens: Optional[int] = None) -> EvidencePack:
        params = {"maxTokens": max_tokens} if max_tokens else None
        res = await self._request("GET", f"/runs/{_seg(run_id)}/evidence", params=params)
        return EvidenceResponse.model_validate(res.json()).pack

    async def search_traces(self, run_id: str, **query: Any) -> list[TraceHit]:
        params = {k: v for k, v in query.items() if v is not None}
        res = await self._request("GET", f"/runs/{_seg(run_id)}/traces", params=params)
        return TracesResponse.model_validate(res.json()).traces

    async def get_trace(self, run_id: str, trace_id: str) -> Optional[TraceResponse]:
        try:
            res = await self._request("GET", f"/runs/{_seg(run_id)}/traces/{_seg(trace_id)}")
        except ApiError as e:
            if e.status == 404:
                return None
            raise
        return TraceResponse.model_validate(res.json())

    async def agent_settings(self) -> AgentSettings:
        res = await self._request("GET", "/agent-config")
        return AgentConfigResponse.model_validate(res.json()).agent

    # --------------------------------------------------------------- findings

    async def find_finding(self, key: FindingKey) -> Optional[Finding]:
        try:
            res = await self._request("GET", "/findings", params=key.wire())
        except ApiError as e:
            if e.status == 404:
                return None
            raise
        return FindingResponse.model_validate(res.json()).finding

    async def save_finding(self, run_id: str, finding: FindingPut) -> Finding:
        res = await self._request("PUT", f"/runs/{_seg(run_id)}/finding", json=finding.wire())
        return FindingResponse.model_validate(res.json()).finding
