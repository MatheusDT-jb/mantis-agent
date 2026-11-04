"""Builds the Copilot side of a run (investigator + Copilot-only pipeline models) from the run settings."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from ports.investigator import Investigator, NullInvestigator


@dataclass
class CopilotWiring:
    investigator: Investigator
    cloud: Any | None          # CopilotPipelineModels in Copilot-only mode
    client_owner: Any | None   # CopilotInvestigator to close at the end of the run

    async def close(self) -> None:
        if self.client_owner is not None and hasattr(self.client_owner, "close"):
            await self.client_owner.close()


def build_copilot(mode: str, use_copilot: bool, token: str | None, *, classify_model: str | None = None,
                  extract_model: str | None = None, investigate_model: str | None = None,
                  allow_logged_in_user: bool = False, no_token_reason: str = "No GitHub token: user is not signed in to Copilot"
                  ) -> CopilotWiring:
    """`allow_logged_in_user` (CLI only): without a token, reuse the locally logged-in Copilot user."""
    needs_copilot = use_copilot or mode == "copilot"
    if not needs_copilot:
        return CopilotWiring(NullInvestigator(), None, None)
    if not token and not allow_logged_in_user:
        return CopilotWiring(NullInvestigator(no_token_reason), None, None)
    from .copilot_investigator import CopilotInvestigator
    from .copilot_pipeline import CopilotPipelineModels

    copilot = CopilotInvestigator(github_token=token, model=investigate_model)
    investigator: Investigator = copilot if use_copilot else NullInvestigator("Copilot double-check is off for this run")
    cloud = CopilotPipelineModels(copilot, classify_model=classify_model, extract_model=extract_model) \
        if mode == "copilot" else None
    return CopilotWiring(investigator, cloud, copilot)
