"""In-memory stand-in for the backend's internal API, with the same lease and checkpoint rules.

Lets the worker, client and checkpointer be tested without a server. The real backend is covered by
rhizel/backend/test/ai-worker.test.ts; both sides share the payload examples in rhizel/ai/contract.
"""

from __future__ import annotations

import json
import re
import time
import uuid
from pathlib import Path
from typing import Any, Optional

import httpx

TOKEN = "test-token-not-a-secret"
EXAMPLES = Path(__file__).resolve().parents[2] / "contract" / "examples"


def example(name: str) -> dict[str, Any]:
    return json.loads((EXAMPLES / name).read_text())


def run_record(**over: Any) -> dict[str, Any]:
    rid = over.pop("id", str(uuid.uuid4()))
    base = {
        "id": rid,
        "agent": "rca",
        "trigger": "new-error-group",
        "application": "orders-api",
        "subjectType": "error-group",
        "subjectId": "eg-1",
        "subjectLabel": "TypeError in PriceMapper.toDto",
        "status": "queued",
        "toolCalls": 0,
        "createdAt": int(time.time() * 1000),
    }
    base.update(over)
    return base


class FakeBackend:
    def __init__(self, max_attempts: int = 3):
        self.runs: dict[str, dict[str, Any]] = {}
        self.locks: dict[str, Optional[str]] = {}
        self.attempts: dict[str, int] = {}
        self.resume: dict[str, Any] = {}
        self.steps: dict[str, list[dict[str, Any]]] = {}
        self.usage: dict[str, list[dict[str, Any]]] = {}
        self.checkpoints: dict[tuple[str, str, str], dict[str, Any]] = {}
        self.writes: dict[tuple[str, str, str], dict[tuple[str, int], dict[str, Any]]] = {}
        self.max_attempts = max_attempts
        self.calls: list[str] = []
        #: evidence pack served for every run (override per test)
        self.evidence: dict[str, Any] = example("evidence-response.json")["pack"]
        self.traces: list[dict[str, Any]] = example("traces-response.json")["traces"]
        self.trace: dict[str, Any] = example("trace-response.json")
        self.agent: dict[str, Any] = example("agent-config-response.json")["agent"]
        self.findings: dict[tuple, dict[str, Any]] = {}

    # ---------------------------------------------------------------- helpers

    def queue(self, **over: Any) -> str:
        r = run_record(**over)
        self.runs[r["id"]] = r
        self.locks[r["id"]] = None
        self.attempts[r["id"]] = 0
        return r["id"]

    def expire(self, run_id: str) -> None:
        """Simulate the lease running out (the holder crashed)."""
        self.runs[run_id]["_expired"] = True

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def _holds(self, run_id: str, worker: str) -> bool:
        r = self.runs.get(run_id)
        return bool(r) and r["status"] == "running" and self.locks.get(run_id) == worker and not r.get("_expired")

    @staticmethod
    def _public(r: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in r.items() if not k.startswith("_")}

    # ---------------------------------------------------------------- routing

    def handle(self, req: httpx.Request) -> httpx.Response:
        if req.headers.get("authorization") != f"Bearer {TOKEN}":
            return httpx.Response(401, json={"error": "invalid service token"})
        worker = req.headers.get("x-rhizel-worker", "")
        path = req.url.path.removeprefix("/api/internal/ai")
        self.calls.append(f"{req.method} {path}")
        body = json.loads(req.content) if req.content else {}
        q = dict(req.url.params)

        if path == "/jobs/claim":
            return self.claim(worker, body)
        if m := re.fullmatch(r"/runs/([^/]+)/(heartbeat|complete|fail|await-approval|steps|usage)", path):
            return self.run_action(m.group(1), m.group(2), worker, body)
        if path == "/agent-config":
            return httpx.Response(200, json={"agent": self.agent})
        if path == "/findings":
            found = self.findings.get(self._finding_key(q))
            return httpx.Response(200, json={"finding": found}) if found else httpx.Response(404, json={"error": "no finding"})
        if m := re.fullmatch(r"/runs/([^/]+)/(evidence|finding|traces)(?:/([^/]+))?", path):
            rid, what, sub = m.group(1), m.group(2), m.group(3)
            if not self._holds(rid, worker):
                return httpx.Response(409, json={"error": "this worker no longer holds the run"})
            if what == "evidence":
                return httpx.Response(200, json={"pack": self.evidence})
            if what == "traces" and sub:
                return httpx.Response(200, json=self.trace) if sub == self.trace["trace"]["id"] else httpx.Response(404, json={"error": "trace not found"})
            if what == "traces":
                hits = [t for t in self.traces if not q.get("status") or (t["status"] == "error") == (q["status"] == "error")]
                return httpx.Response(200, json={"traces": hits})
            finding = {k: v for k, v in body.items() if k != "ttlHours"}
            finding.update(id=str(uuid.uuid4()), runId=rid, createdAt=int(time.time() * 1000), expiresAt=int(time.time() * 1000) + 3_600_000)
            self.findings[self._finding_key(body)] = finding
            return httpx.Response(200, json={"finding": finding})
        if m := re.fullmatch(r"/checkpoints/([^/]+)(/writes|/list)?", path):
            thread, sub = m.group(1), m.group(2)
            if not self._holds(thread, worker):
                return httpx.Response(409, json={"error": "this worker does not hold the run"})
            return self.checkpoint_action(thread, sub, req.method, q, body)
        return httpx.Response(404, json={"error": "not found"})

    @staticmethod
    def _finding_key(d: dict[str, Any]) -> tuple:
        return tuple(d.get(k, "") for k in ("agent", "application", "fingerprint", "commitSha", "graphVersion", "promptVersion"))

    def claim(self, worker: str, body: dict[str, Any]) -> httpx.Response:
        for rid, r in sorted(self.runs.items(), key=lambda kv: kv[1]["createdAt"]):
            claimable = r["status"] == "queued" or (r["status"] == "running" and r.get("_expired"))
            if r["agent"] in body["agents"] and claimable and self.attempts[rid] < self.max_attempts:
                r.pop("_expired", None)
                r["status"] = "running"
                self.locks[rid] = worker
                self.attempts[rid] += 1
                job: dict[str, Any] = {"run": self._public(r), "attempt": self.attempts[rid], "leaseUntil": int(time.time() * 1000) + 60_000}
                if r.get("_graph_version"):
                    job["graphVersion"] = r["_graph_version"]
                if rid in self.resume:
                    job["resume"] = self.resume.pop(rid)
                return httpx.Response(200, json={"job": job})
        return httpx.Response(204)

    def run_action(self, rid: str, action: str, worker: str, body: dict[str, Any]) -> httpx.Response:
        if not self._holds(rid, worker):
            return httpx.Response(409, json={"error": "this worker no longer holds the run"})
        r = self.runs[rid]
        if action == "heartbeat":
            return httpx.Response(200, json={"leaseUntil": int(time.time() * 1000) + 60_000})
        if action == "steps":
            self.steps.setdefault(rid, []).append(body)
            r["toolCalls"] += 1
        elif action == "usage":
            self.usage.setdefault(rid, []).extend(body["entries"])
        elif action == "complete":
            r.update(status="succeeded", outcome=body["outcome"], summary=body.get("summary"), confidence=body.get("confidence"))
            if "prUrl" in body:
                r["prUrl"] = body["prUrl"]
            r["_graph_version"] = body.get("graphVersion")
            self.locks[rid] = None
        elif action == "fail":
            retry = body.get("retryable") and self.attempts[rid] < self.max_attempts
            r.update(status="queued" if retry else "failed", error=body["error"])
            self.locks[rid] = None
            return httpx.Response(200, json={"status": r["status"]})
        elif action == "await-approval":
            r.update(status="awaiting_approval", summary=body.get("summary", r.get("summary")))
            self.locks[rid] = None
        return httpx.Response(200, json={"ok": True})

    def approve(self, rid: str, decision: Any) -> None:
        assert self.runs[rid]["status"] == "awaiting_approval"
        self.runs[rid]["status"] = "queued"
        self.attempts[rid] = 0
        self.resume[rid] = decision

    def checkpoint_action(self, thread: str, sub: Optional[str], method: str, q: dict[str, str], body: dict[str, Any]) -> httpx.Response:
        if sub == "/writes":
            key = (thread, body.get("checkpointNs", ""), body["checkpointId"])
            stored = self.writes.setdefault(key, {})
            for w in body["writes"]:
                inner = (w["taskId"], w["idx"])
                if w["idx"] >= 0 and inner in stored:
                    continue
                stored[inner] = w
            return httpx.Response(200, json={"ok": True})
        if sub == "/list":
            ns, before, limit = q.get("ns"), q.get("before"), int(q.get("limit", 50))
            rows = [c for (t, n, i), c in self.checkpoints.items() if t == thread and (ns is None or n == ns) and (not before or i < before)]
            rows.sort(key=lambda c: c["checkpointId"], reverse=True)
            return httpx.Response(200, json={"checkpoints": rows[:limit]})
        if method == "PUT":
            key = (thread, body.get("checkpointNs", ""), body["checkpointId"])
            self.checkpoints[key] = {"threadId": thread, "createdAt": int(time.time() * 1000), **body}
            return httpx.Response(200, json={"ok": True})
        if method == "DELETE":
            for store in (self.checkpoints, self.writes):
                for k in [k for k in store if k[0] == thread]:
                    del store[k]
            return httpx.Response(200, json={"ok": True})
        ns, cid = q.get("ns", ""), q.get("id")
        rows = [c for (t, n, i), c in self.checkpoints.items() if t == thread and n == ns and (cid is None or i == cid)]
        if not rows:
            return httpx.Response(404, json={"error": "no checkpoint"})
        latest = max(rows, key=lambda c: c["checkpointId"])
        writes = self.writes.get((thread, ns, latest["checkpointId"]), {})
        ordered = sorted(writes.values(), key=lambda w: (w.get("taskPath", ""), w["taskId"], w["idx"]))
        return httpx.Response(200, json={"checkpoint": {**latest, "pendingWrites": ordered}})
