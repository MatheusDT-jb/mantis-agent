"""Ports (interfaces) so the pipeline doesn't depend on a specific AI provider or transport.

Local: CopilotInvestigator (GitHub Copilot SDK). AWS: BedrockInvestigator (Converse API) — same tools.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable, Protocol

from core.golden import GoldenSet
from core.models import Classification, FieldResult, GoldenValidation, Investigation, RuleResult
from core.parsing.document import ParsedDocument
from core.policy import Policy


@dataclass
class InvestigationContext:
    doc: ParsedDocument
    event_type: str
    classification: Classification
    fields: dict[str, FieldResult]
    rules: list[RuleResult]
    golden_validation: GoldenValidation
    golden: GoldenSet
    policy: Policy
    triggers: list[str]
    extra: dict[str, Any] = field(default_factory=dict)


class Investigator(Protocol):
    name: str

    async def investigate(self, ctx: InvestigationContext) -> Investigation: ...


class PipelineModels(Protocol):
    """Cloud models replacing the local ones in Copilot-only mode (classification + extraction)."""
    name: str
    classify_model: str | None
    extract_model: str | None

    async def classify(self, doc: ParsedDocument) -> tuple[Any, list[Any]]: ...

    async def extract(self, doc: ParsedDocument, event_type: str) -> tuple[Any, list[Any]]: ...


class NullInvestigator:
    """Used with --no-copilot or when no credentials are available: escalates instead of investigating."""

    name = "none"

    def __init__(self, reason: str = "Investigation disabled (--no-copilot)"):
        self.reason = reason

    async def investigate(self, ctx: InvestigationContext) -> Investigation:
        return Investigation(triggered=True, trigger_reasons=ctx.triggers, agent=self.name, error=self.reason)


class DelegationRequired(Exception):
    """Raised by a client-delegated port (agents/client.py) when a step must be answered by the MCP client.
    The pipeline attaches the stage and the document state, and pauses the document (planning/11 §3)."""

    def __init__(self, kind: str, packet: dict[str, Any]):
        super().__init__(f"{kind} delegated to the MCP client")
        self.kind = kind
        self.packet = packet
        self.stage: str | None = None
        self.state: dict[str, Any] | None = None


EventCallback = Callable[[dict[str, Any]], None]
