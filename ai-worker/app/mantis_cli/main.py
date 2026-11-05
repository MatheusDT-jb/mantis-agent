"""`mantis`: the Mantis command line. Works from any folder once installed (see `mantis -help`)."""

from __future__ import annotations

import argparse
import sys

HELP = """\
mantis - the Mantis corporate-actions agent from the command line

With your Mantis account (the app must be running)
  mantis -auth
      Sign in to your Mantis account. Shows a link and a code: open the link, sign in to Mantis if asked, enter
      the code and approve this device. The sign-in is kept in the operating system's credential store and
      renewed automatically. GitHub/Copilot comes from the GitHub account linked to your Mantis account.

  mantis -r -d <documents> [-gr <golden records.csv>] [-in <run>] [--new] [-o <folder>]
      Run the workflow through the Mantis app, with your Run settings saved in the app (pipeline mode, models,
      policy). Checks your sign-in and that the models are available, puts the documents in a run and executes
      it, follows the execution and saves the JSONs and the exceptions report. Ctrl+C cancels the execution.
      Asks you to sign in when needed.
      Without -in, a new run is created, named after the folder (or file) and the date. With -in, the documents
      are added to that run (its number in `mantis -runs`, its name or its id) and the whole run is executed
      again; --new executes only the documents it hasn't executed yet.
      -gr adds the CSV to your golden-records library and makes the run use it (your default for new runs stays);
      without -gr the run's set is used (a new run gets your default).

  mantis -runs
      Your runs in the app: documents and latest execution.

  mantis -tel [<run>] [--execution <n>]
      Your runs: pick one (or pass its number, name or id) to see the KPIs of its latest execution (or of
      execution n) - documents, decisions, data quality, timing, AI usage and cost - and the per-document data.

  mantis -logout
      Sign out: ends this device's session in the app and deletes the local sign-in.

  mantis -set-url [<address> | auto]
      Where the app is. With an address (a production URL such as https://mantis.example.com, or a local one such as
      http://localhost:8765), saves it for every command; with auto, goes back to finding it automatically; without
      a value, shows the address in use and where it comes from. Each address keeps its own sign-in (mantis -auth).

Standalone, without the app (only this machine and Copilot through your GitHub account)
  mantis -simple -auth
      Sign in to GitHub for the models of -simple. Shows a code and a URL; enter the code there.

  mantis -simple -r -d <documents> -gr <golden records.csv> [-o <folder>] [--model <id>] [--policy <name>] [--no-check]
      The same workflow run entirely on this machine: the agent, your documents and golden records, and Copilot.
      No Mantis account is needed and nothing is sent to the app; it works while the app isn't running.
      --model     Copilot model for classification, extraction and the double-check (default: the agent's choice)
      --policy    policy profile, e.g. case or production (default: case)
      --no-check  skip the Copilot double-check of uncertain documents (they go to human review)

  mantis -simple -logout
      Delete the GitHub sign-in of -simple from this machine.

  mantis -help
      This help.

Options
  -d, --documents PATH ...   Files and/or folders (folders: the files directly inside). Can be repeated.
  -gr, --golden-records CSV  Golden records file.
  -o, --out FOLDER           Where to save the outputs (default: ./mantis-output/<execution>).
  -in, --in RUN              With -r: add the documents to this run (number, name or id) instead of a new one.
  --new                      With -r -in: execute only the run's documents that weren't executed yet.
  --execution N              With -tel: show execution #N of the run (default: the latest).
  -url, --url URL            Mantis app address for this command only. Otherwise $MANTIS_URL, then the address
                             saved with -set-url, then the one the app writes to ~/.mantis/app.json when started in
                             Development, then http://localhost:8088.
Every option also works with two dashes (--auth, --run, --runs, --set-url, --simple, --tel, --logout, --help).

Examples
  mantis -set-url http://localhost:8765
  mantis -auth
  mantis -r -d ./notices -gr "./golden records.csv"
  mantis -runs
  mantis -r -d ./more-notices -in "notices 2026-11-05 14:02" --new
  mantis -tel 1 --execution 2
  mantis -simple -auth
  mantis -simple -r -d ./notices/aviso.pdf -gr ./golden.csv -o ./results --model gpt-6-sol
"""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        sys.stderr.write(f"mantis: {message}\nRun `mantis -help` for the commands.\n")
        raise SystemExit(2)


def build_parser() -> argparse.ArgumentParser:
    p = _Parser(prog="mantis", add_help=False, allow_abbrev=False)
    p.add_argument("-r", "--run", action="store_true")
    p.add_argument("-runs", "--runs", action="store_true")
    p.add_argument("-simple", "--simple", action="store_true")
    p.add_argument("-auth", "--auth", action="store_true")
    p.add_argument("-logout", "--logout", action="store_true")
    p.add_argument("-set-url", "--set-url", nargs="?", const="", default=None, dest="set_url", metavar="URL")
    p.add_argument("-tel", "--tel", "--telemetry", nargs="?", const="", default=None, metavar="RUN")
    p.add_argument("-help", "--help", "-h", "-?", action="store_true", dest="help")
    p.add_argument("-d", "--documents", nargs="+", action="extend", default=[], metavar="PATH")
    p.add_argument("-gr", "--golden-records", "--golden", metavar="CSV")
    p.add_argument("-o", "--out", metavar="FOLDER")
    p.add_argument("-in", "--in", dest="into", metavar="RUN")
    p.add_argument("--new", action="store_true", dest="only_new")
    p.add_argument("--execution", type=int, metavar="N")
    p.add_argument("-url", "--url", metavar="URL")
    p.add_argument("--model", metavar="ID")
    p.add_argument("--policy", metavar="NAME")
    p.add_argument("--no-check", action="store_true", dest="no_check")
    return p


def _fail(message: str) -> int:
    sys.stderr.write(f"mantis: {message} Run `mantis -help`.\n")
    return 2


def run_cli(argv: list[str]) -> int:
    from .commands import CliError, console

    args = build_parser().parse_args(argv)
    if args.help or not argv:
        print(HELP)
        return 0
    if args.simple and not (args.auth or args.logout or args.tel is not None or args.runs or args.set_url is not None):
        args.run = True  # `mantis -simple -d ...` is accepted as `mantis -simple -r -d ...`
    commands = [name for name, on in (("-r", args.run), ("-runs", args.runs), ("-auth", args.auth), ("-tel", args.tel is not None),
                                      ("-logout", args.logout), ("-set-url", args.set_url is not None)) if on]
    if len(commands) != 1:
        given = f"{' '.join(commands)} given" if commands else "none given"
        return _fail(f"choose one command: -r, -runs, -auth, -tel, -logout or -set-url, with -simple for the standalone ones ({given}).")
    if args.simple and (args.tel is not None or args.runs):
        return _fail("-tel and -runs show your runs in the app; -simple runs never reach the app.")
    if args.set_url is not None and (args.simple or args.url):
        return _fail("-set-url saves the app's address: give it as its value (mantis -set-url <address>).")
    if not args.run and (args.documents or args.golden_records or args.out):
        return _fail("-d, -gr and -o go with -r.")
    if args.run and not args.documents:
        return _fail("-r needs the documents: -d <file or folder>.")
    if (args.into or args.only_new) and (args.simple or not args.run):
        return _fail("-in and --new go with -r (runs in the app).")
    if args.only_new and not args.into:
        return _fail("--new executes the new documents of an existing run: give it with -in <run>.")
    if args.execution is not None and args.tel is None:
        return _fail("--execution goes with -tel.")
    if (args.model or args.policy or args.no_check) and not (args.simple and args.run):
        return _fail("--model, --policy and --no-check go with -simple -r (app runs use your Run settings).")

    from . import commands as c

    try:
        if args.simple:
            if args.auth:
                return c.cmd_simple_auth()
            if args.logout:
                return c.cmd_simple_logout()
            return c.cmd_run_simple(args.documents, args.golden_records, args.out, model=args.model,
                                    policy=args.policy or "case", investigate=not args.no_check)
        if args.auth:
            return c.cmd_auth(args.url)
        if args.set_url is not None:
            return c.cmd_set_url(args.set_url)
        if args.logout:
            return c.cmd_logout(args.url)
        if args.runs:
            return c.cmd_runs(args.url)
        if args.tel is not None:
            return c.cmd_telemetry(args.tel or None, args.url, args.execution)
        return c.cmd_run_app(args.documents, args.golden_records, args.out, args.url, args.into, args.only_new)
    except CliError as e:
        console.print(f"[red]{e}[/red]")
        return e.code
    except c.AppError as e:
        console.print(f"[red]{e}[/red]")
        return 1
    except KeyboardInterrupt:
        console.print("[yellow]Stopped.[/yellow]")
        return 130


def main() -> None:
    if sys.platform == "win32":
        for stream in (sys.stdout, sys.stderr):
            stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    raise SystemExit(run_cli(sys.argv[1:]))


if __name__ == "__main__":
    main()