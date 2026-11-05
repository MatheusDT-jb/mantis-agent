"""Developer commands (formerly the `cae` CLI): run the agent on a batch in-process (Hybrid or Copilot-only), evaluate
the outputs against the labeled set, export the schema, check Ollama and Copilot.

    uv run python -m app.devtools run        # regenerates ../output (the case deliverable)
    uv run python -m app.devtools eval

Users run documents with the `mantis` command instead (app/mantis_cli).
"""

from __future__ import annotations

import asyncio
import json
import logging
import sys
from pathlib import Path

import typer
from rich.console import Console
from rich.table import Table

from core.golden import load_golden
from core.llm.ollama_client import DEFAULT_MODEL, health
from core.models import CorporateActionRecord
from core.pipeline import RunConfig
from core.policy import load_policy
from core.runner import run_batch

app = typer.Typer(add_completion=False, help="Mantis developer tools (python -m app.devtools)")
console = Console()
ROOT = Path(__file__).resolve().parents[2]

ICONS = {"running": "⟳", "success": "✓", "warning": "⚠", "failed": "✗", "skipped": "·", "queued": "◌", "needs_human": "✋"}


@app.command()
def run(
    input: list[Path] = typer.Option([ROOT / "documents"], "--input", "-i", help="Files or folders"),
    golden: Path = typer.Option(ROOT / "golden_records" / "golden records.csv", "--golden", "-g"),
    out: Path = typer.Option(ROOT / "output", "--out", "-o"),
    profile: str = typer.Option("case", "--profile", "-p"),
    model: str = typer.Option(DEFAULT_MODEL, "--model", "-m", help="Ollama model (hybrid mode extraction)"),
    no_copilot: bool = typer.Option(False, "--no-copilot", help="Skip Copilot; uncertain items go to human review"),
    copilot_model: str = typer.Option(None, "--copilot-model", help="Copilot model for the investigation"),
    github_token: str = typer.Option(None, "--github-token", envvar="COPILOT_GITHUB_TOKEN", help="Token with Copilot access"),
    mode: str = typer.Option("hybrid", "--mode", help="hybrid (Laya + Ollama + Copilot) or copilot (Copilot only)"),
    classify_model: str = typer.Option(None, "--classify-model", help="Copilot model for classification (copilot mode)"),
    extract_model: str = typer.Option(None, "--extract-model", help="Copilot model for extraction (copilot mode)"),
):
    """Process a batch of documents and write JSONs + exceptions report."""
    logging.disable(logging.INFO)
    if mode not in ("hybrid", "copilot"):
        console.print("[red]--mode must be hybrid or copilot[/red]")
        raise typer.Exit(2)
    ok, msg = health(model) if mode == "hybrid" else (True, "")
    if not ok:
        console.print(f"[red]LLM not ready:[/red] {msg}")
        raise typer.Exit(2)
    gs = load_golden(golden)
    if gs.errors:
        console.print(f"[red]Golden records invalid:[/red] {gs.errors}")
        raise typer.Exit(2)
    from agents.factory import build_copilot

    wiring = build_copilot(mode, not no_copilot, github_token, classify_model=classify_model,
                           extract_model=extract_model, investigate_model=copilot_model, allow_logged_in_user=True)
    investigator = wiring.investigator

    async def main():
        if wiring.client_owner is not None:
            ok_c, who, _ = await wiring.client_owner.check()
            if not ok_c:
                console.print(f"[yellow]Copilot unavailable ({who}); continuing — investigations escalate to humans.[/yellow]")
                from ports.investigator import NullInvestigator

                await wiring.close()
                cfg.investigator = NullInvestigator(f"Copilot unavailable: {who}")
                cfg.cloud = None
            else:
                console.print(f"[green]Copilot authenticated{'' if who == 'authenticated' else ' as ' + who}[/green]")

        def emit(e: dict):
            if e["type"] == "step" and e["status"] != "queued" and e["status"] != "running":
                ms = e.get("duration_ms")
                console.print(f"  {ICONS.get(e['status'], '?')} [bold]{e['document'][:42]:42}[/bold] {e['stage']:<11} "
                              f"{(str(ms) + 'ms') if ms is not None else '':>8}  {e['message'][:110]}")
            elif e["type"] == "document":
                console.rule(f"{e['document']} → [bold]{e['decision']}[/bold] {e.get('priority') or ''} "
                             f"(confidence {e['confidence']:.2f})")
        cfg.emit = emit
        try:
            return await run_batch(input, out, cfg)
        finally:
            await wiring.close()

    cfg = RunConfig(policy=load_policy(profile), golden=gs, model=model, investigator=investigator, mode=mode,
                    cloud=wiring.cloud)
    console.print(f"Run [bold]{cfg.run_id}[/bold] · mode {mode} · {cfg.models()} · profile {profile} · "
                  f"golden {gs.summary['rows']} rows")
    res = asyncio.run(main())
    t = Table(title=f"Run {res.run_id}")
    for c in ("Document", "Type", "Decision", "Conf.", "Reasons"):
        t.add_column(c)
    for r in res.records:
        t.add_row(r.document.file_name, r.classification.event_type if r.classification else "—", r.routing.decision,
                  f"{r.routing.document_confidence:.2f}", "; ".join(x.code + (f"({x.field})" if x.field else "")
                                                                 for x in r.routing.reasons)[:80])
    console.print(t)
    console.print(f"Outputs in {out}")


@app.command()
def eval(
    out: Path = typer.Option(ROOT / "output", "--out", "-o", help="Folder with record JSONs"),
    expected: Path = typer.Option(Path(__file__).resolve().parents[1] / "tests" / "eval" / "expected", "--expected"),
):
    """Compare record JSONs with the hand-labeled expected results."""
    from tests.eval.evaluate import evaluate

    report = evaluate(out, expected)
    console.print_json(json.dumps(report["summary"]))
    for line in report["mismatches"]:
        console.print(f"[yellow]✗[/yellow] {line}")
    raise typer.Exit(0 if report["summary"]["field_accuracy"] >= 0.95 and report["summary"]["routing_accuracy"] == 1 else 1)


@app.command()
def schema(out: Path = typer.Option(Path(__file__).resolve().parents[1] / "schemas" / "corporate_action_record.schema.json")):
    """Export the JSON Schema of the output record."""
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(CorporateActionRecord.model_json_schema(), indent=2, ensure_ascii=False), encoding="utf-8")
    console.print(f"Schema written to {out}")


@app.command()
def check(model: str = typer.Option(DEFAULT_MODEL, "--model")):
    """Check Ollama and Copilot connectivity."""
    ok, msg = health(model)
    console.print(f"Ollama: {'[green]ok' if ok else '[red]' + msg}")
    from agents.copilot_investigator import CopilotInvestigator

    inv = CopilotInvestigator()

    async def c():
        r = await inv.check()
        await inv.close()
        return r
    ok_c, who, models = asyncio.run(c())
    console.print(f"Copilot: {'[green]' + who if ok_c else '[yellow]' + who}")
    if models:
        console.print(f"Copilot models: {', '.join(models[:20])}")


def main():
    if sys.platform == "win32":
        sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    app()


if __name__ == "__main__":
    main()
