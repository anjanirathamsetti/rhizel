"""The worker's models accept every example in rhizel/ai/contract (the backend tests the same files)."""

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from rhizel_ai import contract as c

EXAMPLES = Path(__file__).resolve().parents[1] / "contract" / "examples"
MODELS = {
    "claim-request.json": c.ClaimRequest,
    "claim-response.json": c.ClaimResponse,
    "step-request.json": c.StepRequest,
    "usage-request.json": c.UsageRequest,
    "complete-request.json": c.CompleteRequest,
    "decision-request.json": c.DecisionRequest,
    "fail-request.json": c.FailRequest,
    "checkpoint-put-request.json": c.CheckpointPut,
    "checkpoint-writes-request.json": c.CheckpointWritesRequest,
    "checkpoint-get-response.json": c.CheckpointGetResponse,
    "evidence-response.json": c.EvidenceResponse,
    "finding-put-request.json": c.FindingPut,
    "finding-get-response.json": c.FindingResponse,
    "resume-payload.json": c.ResumePayload,
    "traces-response.json": c.TracesResponse,
    "trace-response.json": c.TraceResponse,
    "agent-config-response.json": c.AgentConfigResponse,
}


def test_every_example_has_a_model():
    assert sorted(p.name for p in EXAMPLES.glob("*.json")) == sorted(MODELS)


@pytest.mark.parametrize("name", sorted(MODELS))
def test_example_parses_and_round_trips(name):
    data = json.loads((EXAMPLES / name).read_text())
    model = MODELS[name].model_validate(data)
    assert model.wire() == data


def test_unknown_fields_are_rejected():
    data = json.loads((EXAMPLES / "claim-response.json").read_text())
    data["job"]["run"]["surprise"] = 1
    with pytest.raises(ValidationError):
        c.ClaimResponse.model_validate(data)
