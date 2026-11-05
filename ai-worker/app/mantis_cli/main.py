"""`mantis`: the Mantis command line. Works from any folder once installed (see `mantis -help`)."""

from __future__ import annotations

import argparse
import sys

HELP = """\
mantis - the Mantis corporate-actions agent from the command line

Usage
  mantis -auth
      Sign in with GitHub (Copilot). Shows a code and a URL; enter the code there. The token is kept in the
      operating system's credential store and also signs you in to the Mantis app when it is running.

  mantis -r -d <documents> [-gr <golden records.csv>] [-o <folder>]
      Run the workflow through the Mantis app, with your Run settings saved in the app (pipeline mode, models,
      policy). Checks the app, your sign-in and that the models are available, uploads the documents (and the
      golden records, which become the app's active set; without -gr the active set is used), follows the run
      and saves the JSONs and the exceptions report. Ctrl+C cancels the run.

  mantis -simple -r -d <documents> -gr <golden records.csv> [-o <folder>]
      The same workflow run entirely on this machine with Copilot (your `mantis -auth` sign-in), without the app:
      nothing is uploaded or stored in the app. Uses the settings last read from the app.

  mantis -tel [<run>]
      Your runs in the app: pick one (or pass its number or id) to see its KPIs - documents, decisions, data
      quality, timing, AI usage and cost - and the per-document data.

  mantis -help
      This help.

Options
  -d, --documents PATH ...   Files and/or folders (folders: the files directly inside). Can be repeated.
  -gr, --golden-records CSV  Golden records file.
  -o, --out FOLDER           Where to save the outputs (default: ./mantis-output/<run>).
  -url, --url URL            Mantis app address. Otherwise $MANTIS_URL, then the address the app writes to
                             ~/.mantis/app.json when started in Development, then http://localhost:8088.
Every option also works with two dashes (--auth, --run, --simple, --tel, --help).

Examples
  mantis -auth
  mantis -r -d ./notices -gr "./golden records.csv"
  mantis -simple -r -d ./notices/aviso.pdf -gr ./golden.csv -o ./results
  mantis -tel
"""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # type: ignore[override]
        sys.stderr.write(f"mantis: {message}\nRun `mantis -help` for the commands.\n")
        raise SystemExit(2)


def build_parser() -> argparse.ArgumentParser:
    p = _Parser(prog="mantis", add_help=False, allow_abbrev=False)
    p.add_argument("-r", "--run", action="store_true")
    p.add_argument("-simple", "--simple", action="store_true")
    p.add_argument("-auth", "--auth", action="store_true")
    p.add_argument("-tel", "--tel", "--telemetry", nargs="?", const="", default=None, metavar="RUN")
    p.add_argument("-help", "--help", "-h", "-?", action="store_true", dest="help")
    p.add_argument("-d", "--documents", nargs="+", action="extend", default=[], metavar="PATH")
    p.add_argument("-gr", "--golden-records", "--golden", metavar="CSV")
    p.add_argument("-o", "--out", metavar="FOLDER")
    p.add_argument("-url", "--url", metavar="URL")
    return p


def run_cli(argv: list[str]) -> int:
    from .commands import CliError, console

    args = build_parser().parse_args(argv)
    if args.simple:
        args.run = True  # `mantis -simple -d ...` is accepted as `mantis -simple -r -d ...`
    commands = [name for name, on in (("-r", args.run), ("-auth", args.auth), ("-tel", args.tel is not None)) if on]
    if args.help or not argv:
        print(HELP)
        return 0
    if len(commands) != 1:
        given = f"{' '.join(commands)} given" if commands else "none given"
        sys.stderr.write(f"mantis: choose one command: -r, -simple -r, -auth or -tel ({given}). Run `mantis -help`.\n")
        return 2
    if not args.run and (args.documents or args.golden_records or args.out):
        sys.stderr.write("mantis: -d, -gr and -o go with -r. Run `mantis -help`.\n")
        return 2
    if args.run and not args.documents:
        sys.stderr.write("mantis: -r needs the documents: -d <file or folder>. Run `mantis -help`.\n")
        return 2

    from . import commands as c

    try:
        if args.auth:
            return c.cmd_auth(args.url)
        if args.tel is not None:
            return c.cmd_telemetry(args.tel or None, args.url)
        if args.simple:
            return c.cmd_run_simple(args.documents, args.golden_records, args.out)
        return c.cmd_run_app(args.documents, args.golden_records, args.out, args.url)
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
