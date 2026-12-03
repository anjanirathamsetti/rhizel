"""Structured outputs of the RCA models. Field descriptions are part of the prompt: keep them precise."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

Category = Literal["code-bug", "bad-data", "downstream", "config", "infrastructure", "client-error", "unknown"]


class Suspect(BaseModel):
    file: str = Field(description="Source path from the stack or call path, as written there")
    line: Optional[int] = Field(default=None, description="Line number, when the stack gives one")
    reason: str = Field(description="Why this location is suspect, in one sentence")


class Triage(BaseModel):
    """First look at the evidence: what kind of failure this is and whether it is worth a deeper look."""

    category: Category = Field(description="Most likely kind of failure")
    summary: str = Field(description="One or two sentences on what failed and where, from the evidence only")
    worth_investigating: bool = Field(
        description="False only when the evidence already fully explains the failure (e.g. a client sent invalid input "
        "and got a correct 4xx), so reading code would not add anything"
    )
    suspects: list[Suspect] = Field(default_factory=list, description="Code locations to read first, most likely first (at most 5)")
    questions: list[str] = Field(default_factory=list, description="What the investigation must answer (at most 4)")


class EvidenceRef(BaseModel):
    kind: Literal["trace", "span", "log", "file", "commit", "comparison"]
    ref: str = Field(description="Trace id, span name, file path (with :line) or commit SHA")
    detail: str = Field(description="What this shows, in one sentence")


class FileRef(BaseModel):
    path: str
    line: Optional[int] = None


class RcaFinding(BaseModel):
    """The conclusion of the investigation."""

    outcome: Literal["root-cause", "fix-suggested", "no-cause"] = Field(
        description="fix-suggested when you give a concrete fix, root-cause when the cause is clear but no fix, "
        "no-cause when the evidence does not support a cause"
    )
    root_cause: str = Field(description="The cause in one or two sentences: the faulty code, data or dependency and why it fails")
    category: Category
    chain: list[str] = Field(default_factory=list, description="How the failure happened, step by step, from request to error (at most 6)")
    evidence: list[EvidenceRef] = Field(default_factory=list, description="Facts from the evidence or tool results that support the cause")
    files: list[FileRef] = Field(default_factory=list, description="Files and lines involved")
    fix: Optional[str] = Field(default=None, description="The change to make, in words")
    fix_diff: Optional[str] = Field(default=None, description="A unified diff of the fix, only when you read the file")
    confidence: float = Field(ge=0, le=1, description="How sure you are, 0 to 1. Below 0.5 unless code or data confirmed the cause")
    unverified: list[str] = Field(default_factory=list, description="Assumptions you could not check")
