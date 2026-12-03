"""Agent id → spec. A new agent is a new graph module plus one line here."""

from __future__ import annotations

from .base import AgentSpec
from .rca.graph import SPEC as RCA

AGENTS: dict[str, AgentSpec] = {RCA.name: RCA}
