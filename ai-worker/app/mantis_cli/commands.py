"""The mantis commands: -auth / -logout (Mantis account), -r and -tel (through the app), and the standalone
-simple -auth / -simple -r / -simple -logout (this machine only, Copilot through GitHub)."""

from __future__ import annotations

import asyncio
import logging
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

import httpx
from rich import box
from rich.console import Console
from rich.table import Table

from . import credentials, github_auth, mantis_oauth
from .app_client import AppClient, AppError
from .config import ALLOWED_EXTENSIONS, MAX_DOCUMENT_BYTES, github_client_id

console = Console(highlight=False)

TERMINAL_STEPS = {"success", "warning", "failed", "skipped", "needs_human"}
ICONS = {"success": "✓", "warning": "⚠", "failed": "✗", "skipped": "·", "needs_human": "✋"}
FINAL_RUN = {"completed", "failed", "cancelled"}
YES = {"y", "yes", "s", "sim"}


class CliError(Exception):
    def __init__(self, message: str, code: int = 1):
        super().__init__(message)
        self.code = code


def _ask(prompt: str) -> str | None:
    """Reads an answer when a person is at the terminal; None otherwise."""
    if not sys.stdin.isatty():
        return None
    try:
        return input(prompt)
    except EOFError:
        print()
        return None


# ---------------------------------------------------------------------------------------------------- inputs
def collect_documents(paths: list[str]) -> list[Path]:
    """Files given directly or found in the given folders (not recursive), with a supported format and size."""
    files: list[Path] = []
    for raw in paths:
        p = Path(raw).expanduser()
        if not p.exists():
            raise CliError(f"Not found: {raw}", 2)
        candidates = sorted(f for f in p.iterdir() if f.is_file() and not f.name.startswith(".")) if p.is_dir() else [p]
        for f in candidates:
            if f.suffix.lower() not in ALLOWED_EXTENSIONS:
                console.print(f"  [dim]· skipped {f.name}: format not supported[/dim]")
                continue
            size = f.stat().st_size
            if size == 0:
                console.print(f"  [dim]· skipped {f.name}: empty file[/dim]")
                continue
            if size > MAX_DOCUMENT_BYTES:
                console.print(f"  [yellow]· skipped {f.name}: {size / 1048576:.1f} MB is over the "
                              f"{MAX_DOCUMENT_BYTES // 1048576} MB limit[/yellow]")
                continue
            files.append(f.resolve())
    unique = list(dict.fromkeys(files))
    if not unique:
        raise CliError("No supported documents found in " + ", ".join(paths), 2)
    return unique


def golden_path(raw: str) -> Path:
    p = Path(raw).expanduser()
    if not p.is_file():
        raise CliError(f"Golden records file not found: {raw}", 2)
    return p.resolve()


def _copilot_check(token: str) -> tuple[bool, str, list[str]]:
    from agents.copilot_investigator import CopilotInvestigator

    async def go():
        inv = CopilotInvestigator(github_token=token)
        try:
            return await inv.check()
        finally:
            await inv.close()

    return asyncio.run(go())


def _describe(settings: dict, source: str) -> None:
    models = settings.get("models") or {}
    steps = ("classify", "extract", "investigate") if settings.get("pipelineMode") == "copilot" else ("local_extract", "investigate")
    chosen = ", ".join(f"{s}={models.get(s) or 'default'}" for s in steps)
    console.print(f"Settings ({source}): pipeline [bold]{settings.get('pipelineMode', 'hybrid')}[/bold] · "
                  f"Copilot double-check {'on' if settings.get('useCopilot', True) else 'off'} · "
                  f"policy {settings.get('policyProfile') or 'case'} · models {chosen}")


def _account_label(me: dict) -> str:
    account = me.get("account") or {}
    return account.get("email") or account.get("name") or me.get("login") or "your account"


def _print_device_code(code: mantis_oauth.DeviceCode, waiting_for: str) -> None:
    console.print()
    console.print(f"  Open      [bold]{code.verification_uri}[/bold]")
    console.print(f"  Enter     [bold]{code.user_code}[/bold]")
    if code.verification_uri_complete:
        console.print(f"  [dim]or open {code.verification_uri_complete} (the code is already filled in)[/dim]")
    console.print(f"  [dim]Waiting for {waiting_for} (the code expires in {max(1, code.expires_in // 60)} min, Ctrl+C to stop)...[/dim]")


# ---------------------------------------------------------------------------------------------------- -auth / -logout (Mantis)
def _mantis_sign_in(app: AppClient) -> dict:
    """Device flow against the app (approve in the browser); saves the tokens; returns /api/auth/me."""
    with httpx.Client(timeout=30.0, transport=app.auth.transport) as http:
        try:
            code = mantis_oauth.start(app.url, http)
        except (mantis_oauth.AuthError, httpx.HTTPError) as e:
            raise CliError(f"Could not start the Mantis sign-in: {e}") from e
        _print_device_code(code, "your approval in the browser")
        try:
            tokens = mantis_oauth.wait_for_tokens(app.url, code, http)
        except KeyboardInterrupt:
            raise CliError("Sign-in stopped.", 130) from None
        except (mantis_oauth.AuthError, httpx.HTTPError) as e:
            raise CliError(str(e)) from e
    credentials.save_mantis(tokens)
    me = app.me()
    if not me.get("authenticated"):
        raise CliError("The app did not accept the new sign-in. Run `mantis -auth` again.")
    console.print(f"[green]✓[/green] Signed in to Mantis as [bold]{_account_label(me)}[/bold] (saved in {credentials.where()})")
    return me


def _signed_in(app: AppClient) -> dict:
    """The signed-in Mantis account; starts the sign-in when there is none (only when a person is at the terminal)."""
    me = app.current_account()
    if me:
        return me
    if not sys.stdin.isatty():
        raise CliError("Not signed in to Mantis. Run `mantis -auth` first.")
    console.print("You need to sign in to Mantis for this command.")
    return _mantis_sign_in(app)


def _show_account(app: AppClient, me: dict) -> None:
    github = me.get("github") or {}
    copilot = me.get("copilot") or {}
    if not github.get("linked"):
        console.print("[yellow]⚠ No GitHub account is linked: link one in the app (Account → GitHub) to use Copilot.[/yellow]")
    elif copilot.get("ok"):
        console.print(f"[green]✓[/green] GitHub {github.get('login')} linked · Copilot ready · {len(copilot.get('models') or [])} model(s)")
    else:
        console.print(f"[yellow]⚠ GitHub {github.get('login')} is linked, but Copilot is not available: "
                      f"{copilot.get('detail') or 'not checked yet'}[/yellow]")
    s = app.settings()
    _describe(s["settings"], "saved in the app" if s.get("saved") else "app defaults")


def cmd_auth(url: str | None) -> int:
    app = AppClient.find(url)
    try:
        me = app.current_account()
        if me:
            console.print(f"Signed in to Mantis as [bold]{_account_label(me)}[/bold] at {app.url}.")
            if (_ask("Sign in again? [y/N] ") or "").strip().lower() not in YES:
                _show_account(app, me)
                return 0
            _revoke_saved(app.url, app.auth.transport)
        me = _mantis_sign_in(app)
        _show_account(app, me)
        return 0
    finally:
        app.close()


def _revoke_saved(url: str, transport: httpx.BaseTransport | None = None) -> bool:
    """Revokes the saved grant on the server (best effort) and deletes the local tokens."""
    tokens = credentials.load_mantis()
    revoked = False
    if tokens and tokens.get("refresh_token"):
        with httpx.Client(timeout=15.0, transport=transport) as http:
            revoked = mantis_oauth.revoke(url, tokens["refresh_token"], http)
    credentials.save_mantis(None)
    return revoked


def cmd_logout(url: str | None) -> int:
    if not credentials.load_mantis():
        console.print("Not signed in to Mantis.")
        return 0
    try:
        app = AppClient.find(url)
    except AppError:
        credentials.save_mantis(None)
        console.print("Signed out on this machine. The app wasn't reachable to end the session: revoke this device in the "
                      "app (Account → Connected devices).")
        return 0
    try:
        revoked = _revoke_saved(app.url, app.auth.transport)
    finally:
        app.close()
    console.print("[green]✓[/green] Signed out of Mantis" + ("" if revoked else
                  " on this machine (the app didn't confirm the revocation: check Account → Connected devices)"))
    return 0


# ---------------------------------------------------------------------------------------------------- -simple -auth / -logout (GitHub)
def cmd_simple_auth() -> int:
    """GitHub Device Flow for the models of `-simple` (no Mantis account involved)."""
    with httpx.Client(timeout=30.0) as gh:
        current = credentials.load_github()
        if current:
            login = github_auth.get_login(current["token"], gh)
            if login:
                console.print(f"Signed in to GitHub as [bold]{login}[/bold] for `-simple` (token in {credentials.where()}).")
                if (_ask("Sign in again? [y/N] ") or "").strip().lower() not in YES:
                    return _report_copilot(current["token"])
            else:
                console.print("[yellow]The saved GitHub token is no longer valid: signing in again.[/yellow]")
        try:
            code = github_auth.start(github_client_id(), gh)
        except (github_auth.AuthError, httpx.HTTPError) as e:
            raise CliError(f"Could not start the GitHub sign-in: {e}") from e
        _print_device_code(code, "GitHub")
        try:
            token = github_auth.wait_for_token(github_client_id(), code, gh)
        except KeyboardInterrupt:
            raise CliError("Sign-in stopped.", 130) from None
        except (github_auth.AuthError, httpx.HTTPError) as e:
            raise CliError(str(e)) from e
        login = github_auth.get_login(token, gh) or "unknown"
    credentials.save_github(token, login)
    console.print(f"[green]✓[/green] Signed in to GitHub as [bold]{login}[/bold] for `-simple` (saved in {credentials.where()})")
    return _report_copilot(token)


def _report_copilot(token: str) -> int:
    ok, detail, models = _copilot_check(token)
    if ok:
        shown = ", ".join(models[:10]) + (f" (+{len(models) - 10} more)" if len(models) > 10 else "")
        console.print(f"[green]✓[/green] Copilot ready · {len(models)} model(s): {shown}")
        return 0
    console.print(f"[yellow]⚠ Copilot is not available for this GitHub account: {detail}[/yellow]")
    return 1


def cmd_simple_logout() -> int:
    if not credentials.load_github():
        console.print("Not signed in to GitHub for `-simple`.")
        return 0
    credentials.save_github(None)
    console.print("[green]✓[/green] GitHub token for `-simple` deleted from this machine. To revoke it on GitHub too: "
                  "https://github.com/settings/applications")
    return 0

# ---------------------------------------------------------------------------------------------------- -r (app)
def _check_app_models(app: AppClient, me: dict, status: dict, settings: dict) -> None:
    mode = settings.get("pipelineMode", "hybrid")
    models = settings.get("models") or {}
    use_copilot = settings.get("useCopilot", True)
    copilot = me.get("copilot") or ((me.get("github") or {}).get("linked") and app.recheck_copilot()) or None
    copilot_ok = bool(copilot and copilot.get("ok"))
    available = set((copilot or {}).get("models") or [])
    problems: list[str] = []

    def copilot_model(step: str) -> None:
        if (m := models.get(step)) and copilot_ok and m not in available:
            problems.append(f"The {step} model '{m}' is not available to {_account_label(me)}. Pick another one in the app's "
                            f"Run settings. Available: {', '.join(sorted(available)) or 'none'}")

    github_linked = bool((me.get("github") or {}).get("linked"))
    if mode == "copilot":
        if not github_linked:
            problems.append("No GitHub account is linked to your Mantis account: link one in the app (Account → GitHub) "
                            "to use the Copilot-only pipeline.")
        elif not copilot_ok:
            problems.append(f"Copilot is not available: {(copilot or {}).get('detail') or 'not checked'}. "
                            "Re-check it in the app (Account → GitHub).")
        for step in ("classify", "extract") + (("investigate",) if use_copilot else ()):
            copilot_model(step)
    else:
        worker = status.get("worker")
        if str(status.get("models", "")).lower() == "copilot":
            problems.append("This app runs without local models (started with -Models Copilot): choose the Copilot-only "
                            "pipeline in the app's Run settings.")
        elif not worker:
            problems.append("The AI worker is not reachable.")
        elif worker.get("status") != "ok":
            problems.append(f"Local models are not ready: {worker.get('ollama')}")
        else:
            local = models.get("local_extract") or worker.get("model")
            names = worker.get("ollama_models") or []
            if local and names and local not in names:
                problems.append(f"The local extraction model '{local}' is not installed in Ollama (ollama pull {local}).")
        if use_copilot:
            if copilot_ok:
                copilot_model("investigate")
            else:
                why = "no GitHub account is linked" if not github_linked else "Copilot is unavailable"
                console.print(f"[yellow]⚠ {why}: uncertain documents go straight to human review.[/yellow]")
    if problems:
        raise CliError("Cannot run:\n  " + "\n  ".join(problems))
    console.print(f"[green]✓[/green] Models available for the {mode} pipeline"
                  + (f" · Copilot: {len(available)} model(s)" if copilot_ok else ""))


def cmd_run_app(documents: list[str], golden: str | None, out: str | None, url: str | None) -> int:
    files = collect_documents(documents)
    csv = golden_path(golden) if golden else None
    app = AppClient.find(url)
    try:
        console.print(f"App: {app.url} [dim]({app.location.source})[/dim]")
        me = _signed_in(app)
        console.print(f"[green]✓[/green] Signed in as [bold]{_account_label(me)}[/bold]")
        status = app.status()
        s = app.settings()
        settings = s["settings"]
        _describe(settings, "saved in the app" if s.get("saved") else "app defaults")
        _check_app_models(app, me, status, settings)

        console.print(f"Uploading {len(files)} document(s)...")
        ids: list[str] = []
        for r in app.upload_documents(files):
            if r.get("error"):
                console.print(f"  [red]✗[/red] {r.get('fileName')}: {r['error']}")
            elif r.get("id"):
                ids.append(r["id"])
                console.print(f"  [green]✓[/green] {r.get('fileName')}" + (" [dim](already in the app)[/dim]" if r.get("duplicate") else ""))
        if not ids:
            raise CliError("The app accepted none of the documents.")
        golden_id = None
        if csv:
            g = app.upload_golden(csv)
            golden_id = g.get("id")
            console.print(f"[green]✓[/green] Golden records: {g.get('name')} v{g.get('version')} · {g.get('rows')} rows "
                          "[dim](now the active set in the app)[/dim]")
        else:
            console.print("Golden records: the app's active set")

        run = app.start_run(ids, golden_id, settings)
        if run.get("status") == "failed":
            raise CliError(f"The run could not start: {run.get('message')}")
        console.print(f"\nRun [bold]{run.get('shortId')}[/bold] started · {len(ids)} document(s)\n")
        final = _follow(app, run["id"])

        dest = Path(out).expanduser() if out else Path.cwd() / "mantis-output" / final.get("shortId", run["id"])
        saved = [app.download_artifact(run["id"], a["name"], dest) for a in final.get("artifacts") or []]
        _records_table(final.get("shortId", ""), [(r.get("documentName"), r.get("eventType"), r.get("decision"),
                                                    r.get("priority"), r.get("documentConfidence"))
                                                   for r in final.get("records") or []])
        state = final.get("status")
        colour = "green" if state == "completed" else "red"
        console.print(f"[{colour}]Run {final.get('shortId')} {state}[/{colour}]" + (f": {final.get('message')}" if final.get("message") else ""))
        if saved:
            console.print(f"{len(saved)} output file(s) in {dest}")
        return 0 if state == "completed" else 1
    finally:
        app.close()


def _follow(app: AppClient, run_id: str) -> dict:
    printed: set[tuple[str, str]] = set()
    decided: set[str] = set()
    try:
        while True:
            r = app.run(run_id)
            for s in r.get("steps") or []:
                key = (s.get("documentName", ""), s.get("stage", ""))
                if s.get("status") in TERMINAL_STEPS and key not in printed:
                    printed.add(key)
                    ms = s.get("durationMs")
                    console.print(f"  {ICONS.get(s['status'], '?')} {key[0][:42]:42} {key[1]:<11} "
                                  f"{(str(ms) + 'ms') if ms is not None else '':>8}  {(s.get('message') or '')[:100]}")
            for d in r.get("documents") or []:
                if d.get("decision") and d.get("fileName") not in decided:
                    decided.add(d["fileName"])
                    console.print(f"  [bold]→ {d['fileName']}: {d['decision']}[/bold]")
            if r.get("status") in FINAL_RUN:
                console.print()
                return r
            time.sleep(1.5)
    except KeyboardInterrupt:
        console.print("\nCancelling the run...")
        try:
            app.cancel(run_id)
        except AppError:
            pass
        raise CliError("Run cancelled.", 130) from None


def _records_table(run: str, rows: list[tuple]) -> None:
    if not rows:
        return
    t = Table(title=f"Run {run}", box=box.SIMPLE_HEAD)
    t.add_column("Document", overflow="fold", ratio=3)
    for c in ("Type", "Decision", "Priority", "Conf."):
        t.add_column(c, no_wrap=True)
    for doc, kind, decision, priority, conf in rows:
        t.add_row(str(doc), kind or "—", decision or "—", priority or "", f"{conf:.2f}" if isinstance(conf, (int, float)) else "")
    console.print(t)


# ---------------------------------------------------------------------------------------------------- -simple -r
def _github_for_simple() -> dict:
    """The GitHub sign-in of `-simple`; starts it when missing (only when a person is at the terminal)."""
    creds = credentials.load_github()
    if creds:
        return creds
    if not sys.stdin.isatty():
        raise CliError("`-simple` uses Copilot through your GitHub account. Run `mantis -simple -auth` first.")
    console.print("`-simple` uses Copilot through your GitHub account: signing in to GitHub first.")
    cmd_simple_auth()
    creds = credentials.load_github()
    if not creds:
        raise CliError("GitHub sign-in did not complete. Run `mantis -simple -auth`.")
    return creds


def cmd_run_simple(documents: list[str], golden: str | None, out: str | None, *, model: str | None = None,
                   policy: str = "case", investigate: bool = True) -> int:
    """Standalone: the agent, the given documents and golden records, and Copilot. No Mantis account, app or worker."""
    if not golden:
        raise CliError("-simple runs without the app, so it needs the golden records file: -gr <file.csv>", 2)
    files = collect_documents(documents)
    csv = golden_path(golden)
    creds = _github_for_simple()

    from agents.factory import build_copilot
    from core.golden import load_golden
    from core.pipeline import RunConfig
    from core.policy import load_policy
    from core.runner import run_batch

    logging.disable(logging.INFO)
    models = {step: model for step in ("classify", "extract", "investigate")} if model else {}
    use_copilot = investigate
    _describe({"pipelineMode": "copilot", "useCopilot": use_copilot, "policyProfile": policy, "models": models},
              "command line")

    gs = load_golden(csv)
    if gs.errors:
        raise CliError("Golden records invalid:\n  " + "\n  ".join(str(e) for e in gs.errors[:20]), 2)
    wiring = build_copilot("copilot", use_copilot, creds["token"], classify_model=models.get("classify") or None,
                           extract_model=models.get("extract") or None, investigate_model=models.get("investigate") or None)
    cancelled = {"flag": False}
    cfg = RunConfig(policy=load_policy(policy), golden=gs, investigator=wiring.investigator, mode="copilot",
                    cloud=wiring.cloud, cancelled=lambda: cancelled["flag"])
    dest = Path(out).expanduser() if out else Path.cwd() / "mantis-output" / cfg.run_id

    def emit(e: dict) -> None:
        if e["type"] == "step" and e["status"] in TERMINAL_STEPS:
            ms = e.get("duration_ms")
            console.print(f"  {ICONS.get(e['status'], '?')} {e['document'][:42]:42} {e['stage']:<11} "
                          f"{(str(ms) + 'ms') if ms is not None else '':>8}  {e['message'][:100]}")
        elif e["type"] == "document":
            console.print(f"  [bold]→ {e['document']}: {e['decision']}[/bold] {e.get('priority') or ''} "
                          f"(confidence {e['confidence']:.2f})")

    cfg.emit = emit

    async def main():
        try:
            ok, who, available = await wiring.client_owner.check()
            if not ok:
                raise CliError(f"Copilot is not available: {who}. Run `mantis -simple -auth`.")
            missing = [f"{s}='{m}'" for s in ("classify", "extract", "investigate")
                       if (m := models.get(s)) and m not in available and (s != "investigate" or use_copilot)]
            if missing:
                raise CliError(f"Model not available to this GitHub account: {', '.join(missing)}. "
                               f"Available: {', '.join(sorted(available))}")
            console.print(f"[green]✓[/green] Copilot ready ({who}) · running locally, nothing is sent to the app\n")
            return await run_batch(files, dest, cfg)
        finally:
            await wiring.close()

    console.print(f"Run [bold]{cfg.run_id}[/bold] · {len(files)} document(s) · golden {gs.summary['rows']} rows")
    try:
        res = asyncio.run(main())
    except KeyboardInterrupt:
        raise CliError("Run stopped.", 130) from None
    console.print()
    _records_table(res.run_id, [(r.document.file_name, r.classification.event_type if r.classification else None,
                                 r.routing.decision, r.routing.priority, r.routing.document_confidence) for r in res.records])
    console.print(f"[green]Run {res.run_id} finished[/green] · {len(res.outputs)} output file(s) in {dest}")
    return 0


# ---------------------------------------------------------------------------------------------------- -tel
def cmd_telemetry(run_ref: str | None, url: str | None) -> int:
    app = AppClient.find(url)
    try:
        me = _signed_in(app)
        runs = app.my_runs()
        if not runs:
            console.print(f"No runs started by {_account_label(me)} yet. Start one with `mantis -r -d <documents>`.")
            return 0
        chosen = _pick_run(runs, run_ref)
        if chosen is None:
            return 0
        _print_telemetry(chosen, app.telemetry_summary(chosen["id"]), app.telemetry_documents(chosen["id"]))
        return 0
    finally:
        app.close()


def _pick_run(runs: list[dict], ref: str | None) -> dict | None:
    if ref:
        if ref.isdigit() and 1 <= int(ref) <= len(runs):
            return runs[int(ref) - 1]
        matches = [r for r in runs if str(r.get("shortId", "")).lower().startswith(ref.lower()) or r.get("id") == ref]
        if len(matches) == 1:
            return matches[0]
        raise CliError(f"No single run of yours matches '{ref}'.", 2)
    t = Table(title="Your runs", box=box.SIMPLE_HEAD)
    for c in ("#", "Run", "Started", "Status", "Docs", "Pipeline"):
        t.add_column(c)
    for i, r in enumerate(runs, 1):
        t.add_row(str(i), r.get("shortId", ""), _local(r.get("createdAt")), r.get("status", ""), str(r.get("documents", "")),
                  r.get("pipelineMode") or "")
    console.print(t)
    answer = _ask(f"Run to show [1-{len(runs)}, Enter = 1, q = quit]: ")
    if answer is None:
        raise CliError("Choose a run: mantis -tel <number or run id>", 2)
    answer = answer.strip()
    if answer.lower() in ("q", "quit", "exit"):
        return None
    return _pick_run(runs, answer or "1")


def _print_telemetry(run: dict, s: dict, docs: list[dict]) -> None:
    d, q, tm, u, c = (s.get(k) or {} for k in ("documents", "quality", "timing", "usage", "costPerDocument"))
    console.print(f"\n[bold]Run {run.get('shortId')}[/bold] · {run.get('status')} · {_local(run.get('createdAt'))} · "
                  f"{run.get('documents')} document(s) · {run.get('pipelineMode') or ''}\n")
    console.print(f"[bold]Documents[/bold]   total {d.get('total', 0)} · processed {d.get('processed', 0)} · done {d.get('done', 0)} · "
                  f"in review {d.get('inReview', 0)} · investigated by Copilot {d.get('investigated', 0)}")
    console.print(f"  Decisions    {_counts(d.get('byDecision'))}")
    console.print(f"  Event types  {_counts(d.get('byEventType'))}")
    console.print(f"[bold]Data quality[/bold]   fields {q.get('fieldsTotal', 0)} · confident {q.get('confident', 0)} ({_pct(q.get('confidentPct'))}) · "
                  f"uncertain {q.get('uncertain', 0)} ({_pct(q.get('uncertainPct'))}) · corrected by people {q.get('humanCorrected', 0)} "
                  f"({_pct(q.get('correctedPct'))}) · confirmed by people {q.get('humanConfirmed', 0)}")
    console.print(f"[bold]Timing[/bold]   processing {_stat(tm.get('processing'))} · time to done {_stat(tm.get('timeToDone'))} · "
                  f"review wait {_stat(tm.get('reviewWait'))}")
    stages = [f"{x.get('stage')} {_ms((x.get('stat') or {}).get('avgMs'))}" for x in tm.get("byStage") or [] if (x.get("stat") or {}).get("count")]
    if stages:
        console.print(f"  By stage (avg)  {' · '.join(stages)}")
    total = u.get("total") or {}
    console.print(f"[bold]AI usage[/bold]   calls {total.get('calls', 0)} · tokens in {total.get('inputTokens', 0):,} / out "
                  f"{total.get('outputTokens', 0):,} · AI credits {total.get('aiCredits', 0):.4f} · est. ${total.get('estUsd', 0):.4f}")
    for m in (u.get("byModel") or [])[:6]:
        console.print(f"  {m.get('key')} ({m.get('provider')}): {m.get('calls')} call(s) · est. ${m.get('estUsd', 0):.4f}")
    console.print(f"[bold]Cost per document[/bold]   {_usd(c.get('allDocuments'))} all documents · {_usd(c.get('investigatedOnly'))} "
                  f"investigated only · {c.get('aiCreditsPerDocument') or 0} AI credits")
    if docs:
        t = Table(box=box.SIMPLE_HEAD)
        t.add_column("Document", overflow="fold", ratio=3)
        for col in ("Type", "Decision", "Review", "Fields ok/total", "AI credits", "Processing"):
            t.add_column(col, overflow="fold")
        for r in docs:
            t.add_row(r.get("documentName", ""), r.get("eventType") or "—", r.get("decision") or "—", r.get("reviewState") or "",
                      f"{r.get('fieldsConfident', 0)}/{r.get('fieldsTotal', 0)}", f"{r.get('aiCredits', 0):.4f}", _ms(r.get("processingMs")))
        console.print(t)


def _counts(d: dict | None) -> str:
    return " · ".join(f"{k} {v}" for k, v in sorted((d or {}).items(), key=lambda kv: -kv[1])) or "—"


def _pct(v) -> str:
    return "—" if v is None else f"{v}%"


def _usd(v) -> str:
    return "—" if v is None else f"${v:.4f}"


def _ms(v) -> str:
    if v is None:
        return "—"
    return f"{v:.0f} ms" if v < 1000 else f"{v / 1000:.1f} s" if v < 120_000 else f"{v / 60000:.1f} min"


def _stat(st: dict | None) -> str:
    st = st or {}
    if not st.get("count"):
        return "—"
    return f"avg {_ms(st.get('avgMs'))} (p50 {_ms(st.get('p50Ms'))}, p90 {_ms(st.get('p90Ms'))})"


def _local(iso: str | None) -> str:
    if not iso:
        return ""
    try:
        dt = datetime.fromisoformat(iso)  # Python 3.11+ reads the "Z" suffix
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone().strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return iso[:16]
