"""Domain models for the corporate-action record (schema v1.0.0).

These Pydantic models are the single source of truth for the output JSON schema
(`schemas/corporate_action_record.schema.json` is generated from them).
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

SCHEMA_VERSION = "1.2.0"

EventType = Literal[
    "DIVIDENDO",
    "JCP",
    "BONIFICACAO",
    "GRUPAMENTO",
    "DESDOBRAMENTO",
    "SUBSCRICAO",
    "AMORTIZACAO",
    "RENDIMENTO",
    "RESTITUICAO_CAPITAL",
    "OUTRO",
    "NAO_EVENTO",
]
EVENT_TYPES: list[str] = list(EventType.__args__)  # type: ignore[attr-defined]

EventSubtype = Literal["INTERCALAR", "INTERMEDIARIO", "COMPLEMENTAR", "RETIFICACAO", "CANCELAMENTO"]
FieldStatus = Literal["EXTRACTED", "INFERRED", "DECLARED_PENDING", "MISSING", "NOT_APPLICABLE", "ILLEGIBLE"]
RuleOutcome = Literal["PASS", "WARN", "FAIL", "SKIPPED"]
Severity = Literal["BLOCKING", "MAJOR", "MINOR"]
Decision = Literal["AUTO_APPROVED", "APPROVED_WITH_NOTES", "HUMAN_REVIEW", "REJECTED"]
Priority = Literal["HIGH", "MEDIUM", "LOW"]
SourceKind = Literal[
    "NATIVE_PDF", "SCANNED_PDF", "IMAGE", "DOCX", "XLSX", "CSV", "TEXT", "MARKDOWN", "HTML", "EMAIL", "XML", "JSON", "UNKNOWN"
]


class Evidence(BaseModel):
    page: int = Field(description="1-based page number")
    quote: str = Field(description="Exact source text that supports the value")
    char_span: tuple[int, int] | None = Field(default=None, description="Offsets in the parsed full text")
    bbox: list[float] | None = Field(default=None, description="[x0, y0, x1, y1] in page points/pixels")
    match: Literal["EXACT", "NORMALIZED", "FUZZY", "AGENT"] = "EXACT"
    ocr_confidence: float | None = None


class ConfidenceBreakdown(BaseModel):
    final: float = 0.0
    llm: float | None = Field(default=None, description="Extraction-model certainty: geometric mean of value-token "
                              "probabilities (Llama logprobs, hybrid mode) or Copilot's self-reported confidence capped "
                              "at 0.90 (Copilot-only mode)")
    min_token_p: float | None = None
    weakest_token_alternative: str | None = Field(default=None, description="Top alternative at the weakest token")
    evidence: float | None = None
    ocr: float | None = None
    rules: float | None = None
    cross: float = 0.0
    investigation: float | None = None


class Annotation(BaseModel):
    author: str
    verdict: Literal["CONFIRMED", "CORRECTED", "UNRESOLVED", "NOTE"] = "NOTE"
    text: str
    evidence_verified: bool | None = None


class FieldResult(BaseModel):
    value: Any = None
    raw_text: str | None = None
    status: FieldStatus = "MISSING"
    unit: str | None = None
    derivation: str | None = Field(default=None, description="How an INFERRED value was derived")
    confidence: ConfidenceBreakdown = Field(default_factory=ConfidenceBreakdown)
    evidence: list[Evidence] = Field(default_factory=list)
    rules_applied: list[str] = Field(default_factory=list)
    annotations: list[Annotation] = Field(default_factory=list)
    required: bool = False
    needs_review: bool = False
    review_reason: str | None = None


class RuleResult(BaseModel):
    rule_id: str
    description: str
    result: RuleOutcome
    severity: Severity
    fields: list[str] = Field(default_factory=list)
    details: str = ""


class GoldenValidation(BaseModel):
    status: Literal["MATCH", "PARTIAL", "NOT_FOUND"]
    matched_by: str | None = None
    record: dict[str, str] | None = None
    checks: list[RuleResult] = Field(default_factory=list)


class Validation(BaseModel):
    golden_record: GoldenValidation
    rules: list[RuleResult] = Field(default_factory=list)


class Alternative(BaseModel):
    event_type: str
    p: float


class Classification(BaseModel):
    event_type: EventType
    event_subtype: EventSubtype | None = None
    declared_type_in_title: str | None = None
    conflict: bool = False
    confidence: float = 0.0
    classifier: str | None = Field(default=None, description="Decider: 'laya:<checkpoint>' (hybrid), "
                                   "'copilot:<model>' (Copilot-only) or 'keywords' (fallback)")
    llm_label: str | None = Field(default=None, description="Copilot-only mode: label returned by the Copilot model")
    llm_probability: float | None = Field(default=None, description="Copilot-only mode: the model's self-reported "
                                          "confidence (before the 0.90 cap)")
    keyword_label: str | None = None
    keyword_scores: dict[str, float] = Field(default_factory=dict)
    laya_label: str | None = None
    laya_probability: float | None = None              # calibrated Laya probability of laya_label
    laya_probabilities: dict[str, float] = Field(default_factory=dict)
    alternatives: list[Alternative] = Field(default_factory=list)
    multi_event_suspected: bool = False
    justification: str = ""
    evidence: list[Evidence] = Field(default_factory=list)
    tax_treatment_note: str | None = None


class ToolCall(BaseModel):
    tool: str
    args: dict[str, Any] = Field(default_factory=dict)
    result_summary: str = ""


class FieldVerdict(BaseModel):
    field: str
    verdict: Literal["CONFIRMED", "CORRECTED", "UNRESOLVED"]
    value: str | None = None
    confidence_after: float
    evidence_quotes: list[str] = Field(default_factory=list)
    evidence_verified: bool = False
    note: str = ""


class Investigation(BaseModel):
    triggered: bool = False
    trigger_reasons: list[str] = Field(default_factory=list)
    agent: str | None = None
    model: str | None = None
    tool_calls: list[ToolCall] = Field(default_factory=list)
    verdicts: list[FieldVerdict] = Field(default_factory=list)
    classification_verdict: str | None = None
    summary: str | None = None
    error: str | None = None
    # Raw per-call usage (core.usage.UsageEntry) — sent as telemetry events, summarized under audit.llm_usage.
    usage: list[Any] = Field(default_factory=list, exclude=True)


class ReviewReason(BaseModel):
    code: str
    field: str | None = None
    priority: Priority = "MEDIUM"
    message: str


class Routing(BaseModel):
    decision: Decision
    priority: Priority | None = None
    reasons: list[ReviewReason] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
    justification: str = ""
    document_confidence: float = 0.0


class DocumentInfo(BaseModel):
    file_name: str
    sha256: str
    mime_type: str
    size_bytes: int
    pages: int = 0
    source_kind: SourceKind = "UNKNOWN"
    parser: str = ""
    ocr_mean_confidence: float | None = None
    text_chars: int = 0


class RunInfo(BaseModel):
    run_id: str
    processed_at: str
    pipeline_version: str
    policy_profile: str
    pipeline_mode: Literal["hybrid", "copilot", "client"] = Field(
        default="hybrid", description="hybrid: Laya classifies, Ollama extracts, Copilot investigates; "
        "copilot: Copilot classifies, extracts and investigates (no local models besides OCR); "
        "client: an MCP client's own AI provider classifies and extracts (planning/11 M4)")
    models: dict[str, str | None] = Field(default_factory=dict)
    golden_records: dict[str, Any] = Field(default_factory=dict)


class Audit(BaseModel):
    prompt_versions: dict[str, str] = Field(default_factory=dict)
    timings_ms: dict[str, int] = Field(default_factory=dict)
    trace_id: str | None = None
    warnings: list[str] = Field(default_factory=list)
    # Per (provider, model, purpose): calls, tokens, premium requests, AI credits, duration. Local models cost 0.
    llm_usage: list[dict[str, Any]] = Field(default_factory=list)


class CorporateActionRecord(BaseModel):
    schema_version: str = SCHEMA_VERSION
    record_id: str
    document: DocumentInfo
    run: RunInfo
    classification: Classification | None = None
    fields: dict[str, FieldResult] = Field(default_factory=dict)
    validation: Validation | None = None
    investigation: Investigation = Field(default_factory=Investigation)
    routing: Routing
    audit: Audit = Field(default_factory=Audit)
