#!/usr/bin/env bash
# Sets up and starts Mantis with .NET Aspire (Linux / WSL / macOS).
#
# Usage: ./scripts/start.sh [Dev|Prod] [Clean|Initial] [Local|Copilot] [options]
#   1. Asks for the environment and, for Development, which AI models to use (local models + Copilot, or Copilot
#      only for machines that cannot run local models) and which data to start with.
#   2. Checks every prerequisite of that mode and offers to install/start what is missing:
#        both modes  .NET 10 SDK (+ ICU on Linux), Aspire CLI (pinned to the AppHost SDK version: the AppHost runs DCP from it)
#        Development uv + Python 3.12, Node.js >= 22.12, OCR system libraries (Linux); with local models also
#                    Ollama (running) + the LLM model; with Copilot only, that the GitHub Copilot API is reachable
#        Production  Docker (engine running, Linux containers)
#   3. Checks the toolchain for updates and offers to apply them.
#   4. Stops any environment of this repo that is already running (processes and containers; data is kept).
#   5. Development: sets up the project (dotnet local tools, Python packages, npm packages) and pre-downloads the
#      RapidOCR models, the Laya model (local models only) and the Copilot runtime.
#      Both modes: (re)installs the global `mantis` command from this checkout, so it always runs the current code.
#   6. Runs the AppHost (Development also gets "--models Local|Copilot").
# Options:
#   -y, --yes          answer yes to every install/start/update prompt (unattended setup)
#   --skip-updates     skip the toolchain update check (offline or faster start)
#   --check-updates    also report outdated project packages (Aspire, NuGet, dotnet-ef, Python, npm); report only
#   --setup-only       check and set up the environment, then exit without stopping or starting anything
#   -h, --help         show this help
# Installs are per-user where possible (~/.dotnet, ~/.local); system packages (OCR libraries, Ollama, Docker) use sudo.
set -u  # no -e/pipefail: checks fail on purpose and every failure is handled explicitly
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="" DATA="" MODELS="" YES=0 SKIP_UPDATES=0 CHECK_UPDATES=0 SETUP_ONLY=0

lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
usage() { sed -n '2,/^set -u/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

for arg in "$@"; do
  case "$(lower "$arg")" in
    dev) MODE=Dev ;;
    prod) MODE=Prod ;;
    clean) DATA=Clean ;;
    initial) DATA=Initial ;;
    local) MODELS=Local ;;
    copilot) MODELS=Copilot ;;
    -y | --yes | -yes) YES=1 ;;
    --skip-updates | -skipupdates) SKIP_UPDATES=1 ;;
    --check-updates | -checkupdates) CHECK_UPDATES=1 ;;
    --setup-only | -setuponly) SETUP_ONLY=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

# ---- Output helpers -------------------------------------------------------------------------------------------------
if [ -t 1 ]; then
  C_OK=$'\033[32m' C_ERR=$'\033[31m' C_WARN=$'\033[33m' C_INFO=$'\033[36m' C_DIM=$'\033[90m' C_OFF=$'\033[0m'
else
  C_OK="" C_ERR="" C_WARN="" C_INFO="" C_DIM="" C_OFF=""
fi
status() { printf '  %s%-6s%s%s\n' "${3:-}" "$1" "$2" "$C_OFF"; }
ok() { if [ -n "${2:-}" ]; then status "[ok]" "$1  ($2)" "$C_OK"; else status "[ok]" "$1" "$C_OK"; fi; }
heading() { printf '\n%s%s%s\n' "$C_INFO" "$1" "$C_OFF"; }
dim() { printf '        %s%s%s\n' "$C_DIM" "$1" "$C_OFF"; }
step() { printf '  %s->    %s%s\n' "$C_INFO" "$1" "$C_OFF"; }

# Yes/no question (default yes). End of input counts as "no", so unattended runs never install by accident.
confirm() {
  if [ "$YES" = 1 ]; then dim "$1 [Y/n] y (--yes)"; return 0; fi
  local a=""
  if ! read -r -p "        $1 [Y/n] " a; then echo; return 1; fi
  case "$(lower "$a")" in "" | y | yes | s | sim) return 0 ;; *) return 1 ;; esac
}

# Menu answer: prints the choice, or the default on empty input/end of input.
choose() { local a=""; read -r -p "$1" a || true; printf '%s' "${a:-$2}"; }

# ---- Version / network helpers --------------------------------------------------------------------------------------
ver() { printf '%s' "$1" | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n1; }
ver_gt() { # is $1 > $2 (numeric x.y.z)
  local IFS=. i x y
  # shellcheck disable=SC2206  # split on "." on purpose; inputs come from ver() (digits and dots only)
  local -a a=($1) b=($2)
  for i in 0 1 2 3; do
    x=${a[i]:-0} y=${b[i]:-0}
    if ((10#$x > 10#$y)); then return 0; fi
    if ((10#$x < 10#$y)); then return 1; fi
  done
  return 1
}
max_ver() { # highest version among the lines on stdin
  local best="" v line
  while IFS= read -r line; do
    v=$(ver "$line"); [ -z "$v" ] && continue
    if [ -z "$best" ] || ver_gt "$v" "$best"; then best=$v; fi
  done
  [ -n "$best" ] && printf '%s\n' "$best"
}
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@" | awk '{print $1}'; else shasum -a 256 "$@" | awk '{print $1}'; fi; }

# fetch VAR URL [curl args]: GET with a short timeout into VAR; after a network failure (no answer at all) the
# remaining update checks are skipped.
OFFLINE=0
fetch() {
  local __var=$1 out code
  shift
  [ "$OFFLINE" = 1 ] && return 1
  out=$(curl -fsSL --max-time 8 "$@" 2>/dev/null); code=$?
  if [ $code -eq 0 ]; then printf -v "$__var" '%s' "$out"; return 0; fi
  case $code in 5 | 6 | 7 | 28 | 35) OFFLINE=1 ;; esac
  return 1
}

# Python for small JSON reads (uv's interpreter first: on macOS "python3" may be a stub that opens an installer).
pyrun() {
  local p=""
  if command -v uv >/dev/null 2>&1; then p=$(uv python find 2>/dev/null); fi
  [ -z "$p" ] && command -v python3 >/dev/null 2>&1 && p=python3
  [ -z "$p" ] && return 127
  "$p" "$@"
}
# json EXPR: evaluates a Python expression on the JSON document "d" read from stdin; prints "" when it fails.
json() { pyrun -c "import json,sys
try:
    d=json.load(sys.stdin); v=($1)
except Exception:
    v=None
print('' if v is None else v)" 2>/dev/null; }

# ---- Environment ----------------------------------------------------------------------------------------------------
OS=$(uname -s)
IS_WSL=0
[ -n "${WSL_DISTRO_NAME:-}" ] && IS_WSL=1
TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t cae)
trap 'rm -rf "$TMP_DIR"' EXIT
NODE_HOME="$HOME/.local/share/cae-node"  # where this script installs Node.js when it has to

refresh_path() {
  local d
  for d in "$HOME/.local/bin" "$HOME/.cargo/bin" "$HOME/.dotnet" "$HOME/.dotnet/tools"; do
    case ":$PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && PATH="$d:$PATH" ;; esac
  done
  # A per-user .NET (dotnet-install.sh) needs DOTNET_ROOT so global tools such as the Aspire CLI find the runtime.
  if [ -x "$HOME/.dotnet/dotnet" ] && [ -z "${DOTNET_ROOT:-}" ]; then export DOTNET_ROOT="$HOME/.dotnet"; fi
  export PATH
  hash -r
}
refresh_path
if [ "$IS_WSL" = 1 ]; then
  # WSL appends the Windows PATH: Windows npm/node/dotnet would be picked up and break the Linux toolchain.
  PATH=$(printf '%s' "$PATH" | tr ':' '\n' | grep -v '^/mnt/[a-z]/' | paste -sd: -)
  export PATH
  hash -r
fi

# ---- Project facts (read from the repo so the checks follow the code) -----------------------------------------------
ASPIRE_SDK=$(grep -oE 'Aspire\.AppHost\.Sdk/[0-9.]+' "$ROOT/aspire/AppHost/Cae.AppHost.csproj" | head -n1 | cut -d/ -f2)
PYV=$(grep -oE 'requires-python *= *">= *[0-9]+\.[0-9]+' "$ROOT/ai-worker/pyproject.toml" | grep -oE '[0-9]+\.[0-9]+$')
PYV=${PYV:-3.12}
NODE_MIN=22.12.0  # Vite 8 needs ^20.19 || >=22.12; the project targets Node.js 22
LLM_MODEL=llama3.1:8b  # same default and overrides as the AppHost (LlmModel setting)
for f in appsettings.json appsettings.Development.json; do
  m=$(grep -oE '"LlmModel" *: *"[^"]+"' "$ROOT/aspire/AppHost/$f" 2>/dev/null | sed -E 's/.*"([^"]+)"$/\1/')
  [ -n "$m" ] && LLM_MODEL=$m
done
[ -n "${LlmModel:-}" ] && LLM_MODEL=$LlmModel
case "$LLM_MODEL" in *:*) LLM_TAG=$LLM_MODEL ;; *) LLM_TAG="$LLM_MODEL:latest" ;; esac

# ---- Requirement checks ---------------------------------------------------------------------------------------------
# require NAME FIX_TEXT TEST_FN [FIX_FN] [QUESTION]: TEST_FN prints an optional detail and returns 0 when OK. When it
# fails, offers to run FIX_FN (install/start) and checks again.
require() {
  local name=$1 fixtext=$2 test=$3 fix=${4:-} question=${5:-} detail
  if detail=$("$test" 2>/dev/null); then ok "$name" "$detail"; return 0; fi
  status "[x]" "$name" "$C_ERR"
  if [ -n "$fix" ] && confirm "${question:-Install now? ($fixtext)}"; then
    "$fix"
    refresh_path
    if detail=$("$test" 2>/dev/null); then ok "$name" "$detail"; return 0; fi
    status "[x]" "$name - still not available (a new shell may be needed)" "$C_ERR"
  fi
  printf '        %sFix: %s%s\n' "$C_WARN" "$fixtext" "$C_OFF"
  return 1
}

wait_until() { # wait_until TEST_FN SECONDS WHAT
  local i=0
  printf '        %swaiting for %s ' "$C_DIM" "$3"
  while [ "$i" -lt "$2" ]; do
    if "$1" >/dev/null 2>&1; then printf ' ready%s\n' "$C_OFF"; return 0; fi
    printf '.'; sleep 2; i=$((i + 2))
  done
  printf ' timed out%s\n' "$C_OFF"
  return 1
}

pkg_manager() {
  local pm
  for pm in apt-get dnf zypper pacman brew; do command -v "$pm" >/dev/null 2>&1 && { echo "$pm"; return 0; }; done
  return 1
}
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 8 -I "$1" 2>/dev/null; }

# ---- Tool checks and installers -------------------------------------------------------------------------------------
t_dotnet() { dotnet --list-sdks 2>/dev/null | awk '{print $1}' | grep -E '^10\.' | max_ver; }
f_dotnet() {
  curl -fsSL https://dot.net/v1/dotnet-install.sh -o "$TMP_DIR/dotnet-install.sh" &&
    bash "$TMP_DIR/dotnet-install.sh" --channel 10.0 --install-dir "$HOME/.dotnet" || return 1
  dim "Add to your shell profile: export DOTNET_ROOT=\$HOME/.dotnet PATH=\$HOME/.dotnet:\$HOME/.dotnet/tools:\$PATH"
}

t_aspire() {
  local v
  v=$(dotnet tool list -g 2>/dev/null | awk 'tolower($1) == "aspire.cli" {print $2}')
  if [ -z "$v" ] && command -v aspire >/dev/null 2>&1; then v=$(ver "$(aspire --version 2>/dev/null)"); fi
  [ -n "$v" ] && echo "$v"
}
aspire_is_tool() { dotnet tool list -g 2>/dev/null | awk 'tolower($1) == "aspire.cli" {f = 1} END {exit !f}'; }
f_aspire() { dotnet tool install -g Aspire.Cli ${ASPIRE_SDK:+--version "$ASPIRE_SDK"}; }

# RapidOCR uses OpenCV, which needs libGL and GLib (missing on minimal installs, WSL and containers).
has_lib() {
  { ldconfig -p 2>/dev/null || /sbin/ldconfig -p 2>/dev/null; } | grep -q "$1" && return 0
  ls /usr/lib*/"$1"* /usr/lib/*/"$1"* >/dev/null 2>&1
}
t_ocrlibs() { has_lib 'libGL.so.1' && has_lib 'libglib-2.0.so.0'; }
ocrlibs_cmd() {
  case "$(pkg_manager)" in
    apt-get) echo "sudo apt-get update && sudo apt-get install -y libgl1 libglib2.0-0" ;;
    dnf) echo "sudo dnf install -y mesa-libGL glib2" ;;
    zypper) echo "sudo zypper install -y Mesa-libGL1 glib2" ;;
    pacman) echo "sudo pacman -S --needed --noconfirm mesa glib2" ;;
    *) echo "install libGL and GLib with your package manager" ;;
  esac
}
f_ocrlibs() { pkg_manager >/dev/null || return 1; sh -c "$(ocrlibs_cmd)"; }

# .NET needs ICU for globalization on Linux (minimal images and WSL distros may not have it); macOS ships it.
t_icu() {
  case "$(lower "${DOTNET_SYSTEM_GLOBALIZATION_INVARIANT:-}")" in 1 | true) echo "invariant globalization mode"; return 0 ;; esac
  has_lib 'libicuuc.so'
}
icu_cmd() {
  local pkg
  case "$(pkg_manager)" in
    apt-get)
      pkg=$(apt-cache pkgnames libicu 2>/dev/null | grep -E '^libicu[0-9]+$' | sort -V | tail -n1)
      echo "sudo apt-get update && sudo apt-get install -y ${pkg:-libicu-dev}" ;;
    dnf) echo "sudo dnf install -y libicu" ;;
    zypper) echo "sudo zypper install -y libicu" ;;
    pacman) echo "sudo pacman -S --needed --noconfirm icu" ;;
    *) echo "install ICU (libicu) with your package manager" ;;
  esac
}
f_icu() { pkg_manager >/dev/null || return 1; sh -c "$(icu_cmd)"; }

t_uv() { local v; v=$(ver "$(uv --version 2>/dev/null)"); [ -n "$v" ] && echo "$v"; }
f_uv() { curl -LsSf https://astral.sh/uv/install.sh | sh; }
t_python() { local p; p=$(uv python find "$PYV" 2>/dev/null) && [ -n "$p" ] && ver "$("$p" --version 2>&1)"; }
f_python() { uv python install "$PYV"; }

t_node() {
  local v n
  v=$(ver "$(node --version 2>/dev/null)")
  [ -n "$v" ] && ! ver_gt "$NODE_MIN" "$v" && n=$(npm --version 2>/dev/null) && echo "node $v, npm $n"
}
# Official Node.js 22 build (checksum verified) in ~/.local/share/cae-node, linked from ~/.local/bin. No root needed.
f_node() {
  local os arch shas line hash file dir b
  case "$OS" in Linux) os=linux ;; Darwin) os=darwin ;; *) return 1 ;; esac
  case "$(uname -m)" in x86_64 | amd64) arch=x64 ;; aarch64 | arm64) arch=arm64 ;; *) echo "Unsupported CPU $(uname -m)"; return 1 ;; esac
  fetch shas https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt || { echo "Could not reach nodejs.org"; return 1; }
  line=$(printf '%s\n' "$shas" | awk -v s="-$os-$arch.tar.gz" 'substr($2, length($2) - length(s) + 1) == s {print; exit}')
  hash=${line%% *} file=${line##* }
  [ -n "$file" ] || return 1
  step "downloading $file"
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$file" -o "$TMP_DIR/$file" || return 1
  [ "$(sha256 "$TMP_DIR/$file")" = "$hash" ] || { echo "Checksum mismatch for $file"; return 1; }
  mkdir -p "$NODE_HOME" "$HOME/.local/bin" && tar -xzf "$TMP_DIR/$file" -C "$NODE_HOME" || return 1
  dir="$NODE_HOME/${file%.tar.gz}"
  for b in node npm npx; do ln -sf "$dir/bin/$b" "$HOME/.local/bin/$b"; done
  dim "Node.js installed in $dir (linked from ~/.local/bin)"
}

ollama_api() { curl -fsS --max-time 3 "http://localhost:11434$1" 2>/dev/null; }
t_ollama() { command -v ollama >/dev/null 2>&1 || return 1; local v; v=$(ver "$(ollama --version 2>/dev/null)"); echo "${v:-installed}"; }
f_ollama() {
  if [ "$OS" = Darwin ]; then
    command -v brew >/dev/null 2>&1 && brew install ollama && return 0
    echo "Download Ollama from https://ollama.com/download"; return 1
  fi
  curl -fsSL https://ollama.com/install.sh | sh
}
t_ollama_up() { local v; v=$(ollama_api /api/version | grep -oE '"version" *: *"[^"]+"' | grep -oE '[0-9][^"]*'); [ -n "$v" ] && echo "version $v"; }
f_ollama_up() {
  if [ "$OS" = Darwin ] && [ -d /Applications/Ollama.app ]; then
    open -a Ollama
  elif [ -d /run/systemd/system ] && systemctl cat ollama.service >/dev/null 2>&1; then
    sudo systemctl start ollama
  else
    nohup ollama serve >"$HOME/.ollama-serve.log" 2>&1 &
  fi
  wait_until t_ollama_up 60 Ollama
}
t_model() { ollama_api /api/tags | grep -qF "\"name\":\"$LLM_TAG\""; }
f_model() { ollama pull "$LLM_MODEL"; }

t_docker() { command -v docker >/dev/null 2>&1 && echo "CLI $(ver "$(docker --version 2>/dev/null)")"; }
f_docker() {
  if [ "$OS" = Darwin ]; then
    command -v brew >/dev/null 2>&1 && brew install --cask docker && return 0
    echo "Install Docker Desktop from https://www.docker.com/products/docker-desktop/"; return 1
  fi
  if [ "$IS_WSL" = 1 ]; then
    echo "On WSL use Docker Desktop for Windows with WSL integration enabled for this distro (Settings > Resources > WSL integration)."
    return 1
  fi
  curl -fsSL https://get.docker.com -o "$TMP_DIR/get-docker.sh" && sudo sh "$TMP_DIR/get-docker.sh" || return 1
  sudo usermod -aG docker "$USER" && dim "Log out and in again so your user can use docker without sudo."
}
t_engine() {
  [ "$(docker info --format '{{.OSType}}' 2>/dev/null)" = linux ] || return 1
  local v; v=$(docker version --format '{{.Server.Platform.Name}} {{.Server.Version}}' 2>/dev/null); echo "${v# }"
}
f_engine() {
  if [ "$OS" = Darwin ]; then
    open -a Docker
  elif [ "$IS_WSL" = 1 ]; then
    local exe="/mnt/c/Program Files/Docker/Docker/Docker Desktop.exe"
    [ -f "$exe" ] || { echo "Start Docker Desktop on Windows"; return 1; }
    "$exe" >/dev/null 2>&1 &
  else
    sudo systemctl start docker
  fi
  wait_until t_engine 240 'the Docker engine'
}

# A checkout shared with Windows (e.g. /mnt/c/... from WSL) has a Windows .venv and node_modules: syncing them from
# Linux would replace the Windows packages, so a Linux setup needs its own clone.
t_checkout() {
  [ -e "$ROOT/ai-worker/.venv/Scripts/python.exe" ] && return 1
  ls "$ROOT/frontend/node_modules/.bin/"*.cmd >/dev/null 2>&1 && return 1
  return 0
}

# ---- Toolchain updates ----------------------------------------------------------------------------------------------
UPD_NAME=() UPD_CUR=() UPD_NEW=() UPD_APPLY=() UPD_CHECK=()
# report_update NAME CURRENT LATEST APPLY_FN [CHECK_FN] [NEWER auto|yes|no]: an empty APPLY_FN only reports.
report_update() {
  local name=$1 cur=$2 latest=$3 apply=$4 check=${5:-} newer=${6:-auto}
  [ -z "$cur" ] && return 0
  if [ -z "$latest" ]; then
    status "[??]" "$name $cur - could not check for updates ($([ "$OFFLINE" = 1 ] && echo 'offline?' || echo 'no answer'))" "$C_WARN"
    return 0
  fi
  if [ "$newer" = auto ]; then if ver_gt "$latest" "$cur"; then newer=yes; else newer=no; fi; fi
  if [ "$newer" = no ]; then status "[ok]" "$name $cur is up to date" "$C_OK"; return 0; fi
  status "[up]" "$name $cur -> $latest" "$C_WARN"
  if [ -n "$apply" ]; then
    UPD_NAME+=("$name") UPD_CUR+=("$cur") UPD_NEW+=("$latest") UPD_APPLY+=("$apply") UPD_CHECK+=("$check")
  fi
}

# Several copies of a tool on PATH make an update look like it did nothing: only the first copy is used.
shadow_note() {
  local copies n c
  copies=$(type -a -p "$1" 2>/dev/null | while IFS= read -r c; do
    printf '%s\t%s\n' "$(readlink -f "$c" 2>/dev/null || echo "$c")" "$c"
  done | awk -F '\t' '!seen[$1]++ {print $2}') # same file reached through symlinks (e.g. /bin -> /usr/bin) counts once
  n=$(printf '%s\n' "$copies" | grep -c .)
  [ "$n" -lt 2 ] && return 0
  dim "note: $n copies of $1 on PATH; only the first one is used:"
  printf '%s\n' "$copies" | while IFS= read -r c; do dim "  $c  ($(ver "$("$c" --version 2>/dev/null)"))"; done
}

remote_digest() { # digest of the model manifest in the Ollama registry (same value as "digest" in /api/tags)
  local ns=library name ref=$LLM_MODEL tag=latest
  case $ref in */*) ns=${ref%%/*} ref=${ref#*/} ;; esac
  case $ref in *:*) name=${ref%%:*} tag=${ref#*:} ;; *) name=$ref ;; esac
  [ "$OFFLINE" = 1 ] && return 1
  curl -fsSL --max-time 8 -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
    "https://registry.ollama.ai/v2/$ns/$name/manifests/$tag" -o "$TMP_DIR/manifest" 2>/dev/null || return 1
  sha256 "$TMP_DIR/manifest"
}

u_dotnet() {
  if [ "$(command -v dotnet)" = "$HOME/.dotnet/dotnet" ]; then f_dotnet; return; fi
  dim "dotnet at $(command -v dotnet) comes from your package manager: update it there (e.g. sudo apt-get install --only-upgrade dotnet-sdk-10.0)."
  return 1
}
u_aspire() { dotnet tool update -g Aspire.Cli --version "$ASPIRE_SDK" --allow-downgrade; }
u_uv() { uv self update && return 0; dim "uv at $(command -v uv) was not installed by the standalone installer: update it with the tool that installed it."; return 1; }
u_python() { uv python upgrade "$PYV"; }
c_node() { ver "$(node --version 2>/dev/null)"; }
u_node() {
  local target
  target=$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)
  case "$target" in "$NODE_HOME"/*) f_node; return ;; esac
  dim "Node.js at $(command -v node) was not installed by this script: update it with the tool that installed it."
  return 1
}
c_ollama() { ver "$(t_ollama_up)"; }
u_ollama() {
  if [ "$OS" = Darwin ]; then
    if command -v brew >/dev/null 2>&1 && brew list ollama >/dev/null 2>&1; then brew upgrade ollama
    else dim "The Ollama app updates itself (menu bar > Restart to update)."; return 1; fi
  else
    curl -fsSL https://ollama.com/install.sh | sh
  fi
  t_ollama_up >/dev/null || f_ollama_up
}
u_model() { t_ollama_up >/dev/null || f_ollama_up; ollama pull "$LLM_MODEL"; }
c_docker_desktop() { ver "$(docker version --format '{{.Server.Platform.Name}}' 2>/dev/null)"; }
u_docker_desktop() { brew upgrade --cask docker; }

check_updates() {
  heading "Checking for updates..."
  local body cur latest pys pydir lts ldig rdig newer platform cast
  latest=""
  fetch body https://builds.dotnet.microsoft.com/dotnet/release-metadata/10.0/releases.json &&
    latest=$(ver "$(printf '%s' "$body" | grep -oE '"latest-sdk" *: *"[^"]+"' | head -n1)")
  report_update ".NET 10 SDK" "$(t_dotnet)" "$latest" u_dotnet t_dotnet
  shadow_note dotnet

  # The Aspire CLI is pinned to the AppHost SDK; newer Aspire releases are a project update (--check-updates).
  cur=$(t_aspire)
  if [ -n "$cur" ] && [ -n "$ASPIRE_SDK" ]; then
    if [ "$cur" = "$ASPIRE_SDK" ]; then status "[ok]" "Aspire CLI $cur matches the AppHost SDK" "$C_OK"
    elif aspire_is_tool; then report_update "Aspire CLI (pinned to the AppHost SDK)" "$cur" "$ASPIRE_SDK" u_aspire "" yes
    else status "[!]" "Aspire CLI $cur differs from the AppHost SDK $ASPIRE_SDK (standalone install: run 'aspire update --self')" "$C_WARN"; fi
  fi

  if [ "$MODE" = Dev ]; then
    latest=""
    fetch body https://pypi.org/pypi/uv/json && latest=$(printf '%s' "$body" | json "d['info']['version']")
    report_update uv "$(t_uv)" "$latest" u_uv t_uv
    shadow_note uv

    # Patch releases of the uv-managed Python (the project venv follows them through uv's minor-version link).
    pydir=$(uv python dir 2>/dev/null)
    pys=$(uv python list "$PYV" --output-format json 2>/dev/null)
    local key="key=lambda v: [int(p) if p.isdigit() else 0 for p in v.split('.')]"
    local sel="x.get('implementation') == 'cpython' and x.get('variant', 'default') == 'default'"
    cur=$(printf '%s' "$pys" | json "max((x['version'] for x in d if $sel and (x.get('path') or '').startswith('$pydir')), $key, default=None)")
    latest=$(printf '%s' "$pys" | json "max((x['version'] for x in d if $sel), $key, default=None)")
    [ -n "$pydir" ] && report_update "Python $PYV (uv-managed)" "$cur" "$latest" u_python

    cur=$(c_node)
    if [ -n "$cur" ]; then
      latest="" lts=""
      if fetch body https://nodejs.org/dist/index.json; then
        latest=$(printf '%s' "$body" | json "max((x['version'][1:] for x in d if x['version'].startswith('v${cur%%.*}.')), key=lambda v: [int(p) for p in v.split('.')], default=None)")
        lts=$(printf '%s' "$body" | json "next((x['version'] + ' (' + x['lts'] + ')' for x in d if x['lts']), None)")
      fi
      report_update "Node.js ${cur%%.*}.x" "$cur" "$latest" u_node c_node
      shadow_note node
      if [ -n "$lts" ] && [ "$(ver "$lts" | cut -d. -f1)" -gt "${cur%%.*}" ] 2>/dev/null; then
        dim "note: Node.js $lts is the newest LTS line; the project targets Node.js 22"
      fi
    fi

    if [ "$MODELS" = Local ]; then
      cur=$(c_ollama) latest=""
      [ -n "$cur" ] && fetch body https://api.github.com/repos/ollama/ollama/releases/latest &&
        latest=$(ver "$(printf '%s' "$body" | grep -oE '"tag_name" *: *"[^"]+"' | head -n1)")
      report_update Ollama "$cur" "$latest" u_ollama c_ollama
      shadow_note ollama
      ldig=$(ollama_api /api/tags | json "next((m['digest'] for m in d['models'] if m['name'] == '$LLM_TAG'), None)")
      if [ -n "$ldig" ]; then
        rdig=$(remote_digest) newer=""
        if [ -n "$rdig" ]; then if [ "$rdig" = "$ldig" ]; then newer=no; else newer=yes; fi; fi
        report_update "Model $LLM_MODEL" "${ldig:0:12}" "${rdig:0:12}" u_model "" "${newer:-auto}"
      fi
    else
      status "[--]" "Ollama + model: not used (Copilot only)" "$C_DIM"
    fi
  else
    platform=$(docker version --format '{{.Server.Platform.Name}}' 2>/dev/null)
    case "$platform" in
      *"Docker Desktop"*)
        cast=https://desktop.docker.com/win/main/amd64/appcast.xml
        if [ "$OS" = Darwin ]; then
          cast=https://desktop.docker.com/mac/main/amd64/appcast.xml
          [ "$(uname -m)" = arm64 ] && cast=https://desktop.docker.com/mac/main/arm64/appcast.xml
        fi
        latest=""
        fetch body "$cast" && latest=$(printf '%s' "$body" | grep -oE 'shortVersionString="[^"]+"' | max_ver)
        if [ "$OS" = Darwin ] && command -v brew >/dev/null 2>&1 && brew list --cask docker >/dev/null 2>&1; then
          report_update "Docker Desktop" "$(c_docker_desktop)" "$latest" u_docker_desktop c_docker_desktop
        else
          report_update "Docker Desktop" "$(c_docker_desktop)" "$latest" ""
          if [ -n "$latest" ] && ver_gt "$latest" "$(c_docker_desktop)"; then
            if [ "$IS_WSL" = 1 ]; then dim "Update Docker Desktop on Windows (its updater or scripts\\start.ps1)."; else dim "Update Docker Desktop with its own updater."; fi
          fi
        fi
        ;;
      *)
        cur=$(ver "$(docker version --format '{{.Server.Version}}' 2>/dev/null)") latest=""
        fetch body https://api.github.com/repos/moby/moby/releases/latest &&
          latest=$(ver "$(printf '%s' "$body" | grep -oE '"tag_name" *: *"[^"]+"' | head -n1)")
        report_update "Docker Engine" "$cur" "$latest" ""
        if [ -n "$cur" ] && [ -n "$latest" ] && ver_gt "$latest" "$cur"; then
          dim "Docker Engine updates come from your package manager (e.g. sudo apt-get install --only-upgrade docker-ce docker-ce-cli containerd.io)."
        fi
        ;;
    esac
    shadow_note docker
  fi

  [ ${#UPD_NAME[@]} -eq 0 ] && return 0
  local when="after stopping the running environment"
  [ "$SETUP_ONLY" = 1 ] && when="now (a running environment of this repo may lock files: stop it first)"
  if ! confirm "Apply ${#UPD_NAME[@]} update(s) $when?"; then
    UPD_NAME=() UPD_CUR=() UPD_NEW=() UPD_APPLY=() UPD_CHECK=()
    dim "Skipped. Run with --skip-updates to skip this check."
  fi
}

apply_updates() {
  local i now
  [ ${#UPD_NAME[@]} -eq 0 ] && return 0
  heading "Applying updates..."
  for ((i = 0; i < ${#UPD_NAME[@]}; i++)); do
    step "${UPD_NAME[i]} ${UPD_CUR[i]} -> ${UPD_NEW[i]}"
    "${UPD_APPLY[i]}" || status "[!]" "${UPD_NAME[i]}: the update did not complete" "$C_WARN"
    refresh_path
    [ -z "${UPD_CHECK[i]}" ] && continue
    now=$("${UPD_CHECK[i]}" 2>/dev/null)
    if [ -n "$now" ] && ver_gt "$now" "${UPD_CUR[i]}"; then status "[ok]" "${UPD_NAME[i]} is now $now" "$C_OK"
    else status "[!]" "${UPD_NAME[i]} is still ${now:-?} on PATH: the copy in use was not updated (see the notes above)" "$C_WARN"; fi
  done
}

# ---- Project setup (Development) ------------------------------------------------------------------------------------
# Returns 1 when a required step fails; model pre-downloads only warn (the worker also fetches them lazily).
show_tail() { printf '%s\n' "$1" | tail -n "${2:-15}" | sed 's/^/        /'; }
setup_project() {
  heading "Setting up the project..."
  local rc=0 out hub marker
  if out=$(cd "$ROOT" && dotnet tool restore 2>&1); then ok ".NET local tools (dotnet-ef)"
  else status "[x]" ".NET local tools (dotnet tool restore)" "$C_ERR"; show_tail "$out"; rc=1; fi

  if (cd "$ROOT/ai-worker" && uv sync --check >/dev/null 2>&1); then
    ok "Python packages" "ai-worker/.venv in sync with uv.lock"
  else
    step "Python packages: uv sync (first run downloads torch and friends, a few minutes)"
    if (cd "$ROOT/ai-worker" && uv sync); then ok "Python packages" "ai-worker/.venv"
    else status "[x]" "Python packages (uv sync failed)" "$C_ERR"; return 1; fi
  fi

  if ls "$ROOT"/ai-worker/.venv/lib/python*/site-packages/rapidocr/models/*.onnx >/dev/null 2>&1; then
    ok "OCR models (RapidOCR)"
  else
    step "OCR models (RapidOCR): downloading"
    if (cd "$ROOT/ai-worker" && uv run --no-sync python -c "from rapidocr import RapidOCR; RapidOCR()"); then ok "OCR models (RapidOCR)"
    else status "[!]" "OCR models could not be downloaded now; the worker retries on the first scanned page" "$C_WARN"; fi
  fi

  if [ "$MODELS" != Local ]; then
    status "[--]" "Laya model (not used: Copilot only)" "$C_DIM"
  elif printf '%s' "${CAE_LAYA:-1}" | grep -qiE '^(0|false|no|off)$'; then
    status "[--]" "Laya model (disabled by CAE_LAYA)" "$C_DIM"
  else
    hub=${HF_HUB_CACHE:-${HF_HOME:-$HOME/.cache/huggingface}/hub}
    if ls -d "$hub"/models--convaiinnovations--laya*/snapshots/* >/dev/null 2>&1; then
      ok "Laya model" "Hugging Face cache"
    else
      step "Laya model: downloading (~650 MB, once)"
      if (cd "$ROOT/ai-worker" && uv run --no-sync python -c "from core.llm import laya_client; assert laya_client.preload(), laya_client.status()"); then ok "Laya model"
      else status "[!]" "Laya model could not be loaded now; classification falls back to keyword markers until it is" "$C_WARN"; fi
    fi
  fi

  # Idempotent: returns at once (no network) when the runtime pinned by the SDK is already cached.
  if out=$(cd "$ROOT/ai-worker" && uv run --no-sync python -m copilot download-runtime 2>&1); then ok "Copilot runtime"
  else show_tail "$out" 5; status "[!]" "Copilot runtime could not be downloaded now; the SDK downloads it on first use" "$C_WARN"; fi

  # Aspire also runs "npm install" at every start; doing it here surfaces problems before anything starts.
  marker="$ROOT/frontend/node_modules/.package-lock.json"
  if [ -f "$marker" ] && ! [ "$ROOT/frontend/package-lock.json" -nt "$marker" ]; then
    ok "Frontend packages" "frontend/node_modules"
  else
    step "Frontend packages: npm install"
    if (cd "$ROOT/frontend" && npm install --no-fund --no-audit); then ok "Frontend packages" "frontend/node_modules"
    else status "[x]" "Frontend packages (npm install failed)" "$C_ERR"; rc=1; fi
  fi
  return $rc
}

# ---- The global `mantis` command ------------------------------------------------------------------------------------
# An editable uv tool install of ai-worker: `mantis` works from any folder and runs this checkout's code. Reinstalled at
# every start (with its dependencies), so a pulled update is always what runs; destroy.sh uninstalls it. A failure only
# prints a warning.
install_mantis_cli() {
  command -v uv >/dev/null 2>&1 || return 0
  local receipt here note out
  receipt="$(uv tool dir 2>/dev/null)/mantis/uv-receipt.toml"
  here="$ROOT/ai-worker"
  note="installed from this checkout"
  if [ -f "$receipt" ]; then
    if grep -qF "editable = \"$here\"" "$receipt"; then note="reinstalled from this checkout"
    else note="reinstalled from this checkout (was $(sed -n 's/.*editable = "\([^"]*\)".*/\1/p' "$receipt" | head -n 1))"; fi
  fi
  if ! out=$(uv tool install --editable "$here" --force --reinstall 2>&1); then
    status "[x]" "mantis command could not be (re)installed" "$C_ERR"
    printf '%s\n' "$out" | tail -n 15 | sed 's/^/        /'
    dim "Later: uv tool install --editable \"$here\" --force --reinstall"
    return 0
  fi
  refresh_path
  if command -v mantis >/dev/null 2>&1; then ok "mantis command" "$note; type mantis -help in any folder"
  else
    uv tool update-shell >/dev/null 2>&1
    ok "mantis command" "$note; open a new shell so $(uv tool dir --bin 2>/dev/null) is on PATH"
  fi
}

# ---- Project package updates (--check-updates, report only) ---------------------------------------------------------
PY_NUGET='import json, os, sys
d = json.load(sys.stdin)
for p in d.get("projects") or []:
    for f in p.get("frameworks") or []:
        for k in f.get("topLevelPackages") or []:
            print("%s: %s %s -> %s" % (os.path.splitext(os.path.basename(p["path"].replace("\\", "/")))[0], k["id"], k["resolvedVersion"], k["latestVersion"]))'
PY_UV='import json, re, sys
norm = lambda n: re.sub(r"[-_.]+", "-", n).lower()
direct = {norm(m) for m in re.findall(r"\"([A-Za-z0-9][A-Za-z0-9._-]*)", open(sys.argv[1], encoding="utf-8").read())}
transitive = 0
for p in json.load(sys.stdin):
    if norm(p["name"]) in direct: print("%s %s -> %s" % (p["name"], p["version"], p["latest_version"]))
    else: transitive += 1
print("#%d" % transitive)'
PY_NPM='import json, sys
for k, v in (json.load(sys.stdin) or {}).items():
    print("%s %s -> %s  (in range: %s)" % (k, v.get("current"), v.get("latest"), v.get("wanted")))'

check_project_updates() {
  heading "Checking project packages for updates (report only, nothing is changed)..."
  local count=0 body latest efv line
  if fetch body https://api.nuget.org/v3-flatcontainer/aspire.apphost.sdk/index.json; then
    latest=$(printf '%s' "$body" | grep -oE '"[0-9]+\.[0-9]+\.[0-9]+"' | tr -d '"' | max_ver)
    if [ -n "$latest" ] && [ -n "$ASPIRE_SDK" ] && ver_gt "$latest" "$ASPIRE_SDK"; then
      status "[up]" "Aspire $ASPIRE_SDK -> $latest  (Aspire.AppHost.Sdk + Aspire.* packages in aspire/AppHost; this script then re-pins the CLI)" "$C_WARN"
      count=$((count + 1))
    fi
  fi
  efv=$(grep -A1 '"dotnet-ef"' "$ROOT/dotnet-tools.json" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1)
  if [ -n "$efv" ] && fetch body https://api.nuget.org/v3-flatcontainer/dotnet-ef/index.json; then
    latest=$(printf '%s' "$body" | grep -oE "\"${efv%%.*}\.[0-9]+\.[0-9]+\"" | tr -d '"' | max_ver)
    if [ -n "$latest" ] && ver_gt "$latest" "$efv"; then status "[up]" "dotnet-ef $efv -> $latest  (dotnet-tools.json)" "$C_WARN"; count=$((count + 1)); fi
  fi

  body=$(cd "$ROOT" && dotnet list CorporateActions.sln package --outdated --format json 2>/dev/null)
  while IFS= read -r line; do
    [ -n "$line" ] && { status "[up]" "NuGet   $line" "$C_WARN"; count=$((count + 1)); }
  done <<EOF
$(printf '%s' "$body" | pyrun -c "$PY_NUGET" 2>/dev/null)
EOF

  if [ -d "$ROOT/ai-worker/.venv" ]; then
    while IFS= read -r line; do
      case "$line" in
        "") ;;
        "#0") ;;
        "#"*) dim "+ ${line#\#} transitive Python package(s) with newer versions" ;;
        *) status "[up]" "Python  $line" "$C_WARN"; count=$((count + 1)) ;;
      esac
    done <<EOF
$( (cd "$ROOT/ai-worker" && uv pip list --outdated --format json 2>/dev/null) | pyrun -c "$PY_UV" "$ROOT/ai-worker/pyproject.toml" 2>/dev/null)
EOF
  fi

  if [ -d "$ROOT/frontend/node_modules" ]; then
    while IFS= read -r line; do
      [ -n "$line" ] && { status "[up]" "npm     $line" "$C_WARN"; count=$((count + 1)); }
    done <<EOF
$( (cd "$ROOT/frontend" && npm outdated --json 2>/dev/null) | pyrun -c "$PY_NPM" 2>/dev/null)
EOF
  fi

  if [ "$count" -eq 0 ]; then status "[ok]" "All project packages are up to date" "$C_OK"; return 0; fi
  dim "$count project package update(s). Nothing was changed. To apply: 'uv lock --upgrade-package <name>' then 'uv sync'"
  dim "(ai-worker), 'npm install <name>@latest' (frontend), or edit the version in the .csproj / dotnet-tools.json."
}

# Stop an environment of this repo that is already running (processes and labeled containers; data is kept).
stop_running_environment() {
  local apphosts dcps strays left pid
  apphosts="$(pgrep -f 'Cae\.AppHost' || true)"
  dcps=""
  for pid in $apphosts; do dcps="$dcps $(pgrep -f "dcp.* --monitor $pid" || true)"; done
  strays="$(pgrep -f "Cae\.Backend|$ROOT/ai-worker/.*uvicorn|$ROOT/frontend/.*vite" || true)"
  left=""
  command -v docker >/dev/null 2>&1 && left="$(docker ps -aq --filter label=cae.app=corporate-actions-agent 2>/dev/null || true)"
  if [[ -z "${apphosts// /}${dcps// /}${strays// /}$left" ]]; then echo "No running environment found."; return; fi
  echo "Stopping the running environment..."
  [[ -n "$apphosts" ]] && kill $apphosts 2>/dev/null || true
  for _ in $(seq 1 60); do
    alive=0; for pid in $dcps; do kill -0 "$pid" 2>/dev/null && alive=1; done
    [[ "$alive" == "0" ]] && break; sleep 0.5
  done
  for pid in $apphosts $dcps $strays; do pkill -9 -P "$pid" 2>/dev/null || true; kill -9 "$pid" 2>/dev/null || true; done
  if command -v docker >/dev/null 2>&1; then
    left="$(docker ps -aq --filter label=cae.app=corporate-actions-agent 2>/dev/null || true)"
    [[ -n "$left" ]] && docker rm -f $left >/dev/null 2>&1 || true
  fi
  sleep 2
  echo "  [ok] previous environment stopped"
}

# ---- Main -----------------------------------------------------------------------------------------------------------
if [ -z "$MODE" ]; then
  heading "Which environment do you want to start?"
  echo "  [1] Development       - SQLite, services run natively (dotnet / uv / npm); local models or Copilot only"
  echo "  [2] Production-style  - everything in Docker containers, PostgreSQL, SeaweedFS (S3), Ollama container"
  if [ "$(choose 'Choose 1 or 2 [1]: ' 1)" = 2 ]; then MODE=Prod; else MODE=Dev; fi
fi
if [ "$MODE" = Dev ] && [ -z "$MODELS" ]; then
  heading "Which AI models do you want to use?"
  echo "  [1] Local models + Copilot  - Llama (Ollama) extracts and Laya classifies on this machine; Copilot investigates and chats"
  echo "  [2] Copilot only            - no local models, nothing to download or run locally (machines that cannot run them)"
  if [ "$(choose 'Choose 1 or 2 [1]: ' 1)" = 2 ]; then MODELS=Copilot; else MODELS=Local; fi
fi
[ "$MODE" = Prod ] && MODELS=Local # Production-style always runs its own Ollama container
if [ "$MODE" = Dev ] && [ -z "$DATA" ] && [ "$SETUP_ONLY" = 0 ]; then
  heading "Which data do you want to start with?"
  echo "  [1] No data       - empty environment: no documents, no golden records, no runs (recreated at every start)"
  echo "  [2] Initial data  - the 8 sample notices + default golden records (persistent, keeps your previous work)"
  if [ "$(choose 'Choose 1 or 2 [2]: ' 2)" = 1 ]; then DATA=Clean; else DATA=Initial; fi
fi

DESC=""
if [ "$MODE" = Dev ]; then
  if [ "$MODELS" = Local ]; then DESC=" (local models + Copilot)"; else DESC=" (Copilot only, no local models)"; fi
fi
heading "Checking prerequisites for $MODE mode$DESC..."
[ "$IS_WSL" = 1 ] && dim "WSL: Windows programs are left out of PATH for this run, so the Linux toolchain is used."
OK=1
NEED_GB=15
[ "$MODE" = Dev ] && [ "$MODELS" = Copilot ] && NEED_GB=5
FREE_GB=$(df -Pk "$HOME" 2>/dev/null | awk 'NR == 2 {printf "%d", $4 / 1048576}')
if [ -n "$FREE_GB" ] && [ "$FREE_GB" -lt "$NEED_GB" ]; then
  status "[!]" "Only $FREE_GB GB free in $HOME - a first setup needs ~$NEED_GB GB" "$C_WARN"
else
  ok "Disk space" "$FREE_GB GB free in $HOME"
fi

require ".NET 10 SDK" "curl -fsSL https://dot.net/v1/dotnet-install.sh | bash -s -- --channel 10.0" t_dotnet f_dotnet || OK=0
if [ "$OS" = Linux ]; then require "ICU library (.NET globalization)" "$(icu_cmd)" t_icu f_icu || OK=0; fi
# The AppHost sets AspireUseCliBundle: DCP and the dashboard come from the Aspire CLI install, not from NuGet.
require "Aspire CLI" "dotnet tool install -g Aspire.Cli --version $ASPIRE_SDK" t_aspire f_aspire || OK=0

if [ "$MODE" = Dev ]; then
  if [ "$IS_WSL" = 1 ] || ! t_checkout; then
    require "Project folder usable from Linux" \
      "this checkout's ai-worker/.venv and frontend/node_modules belong to Windows and would be replaced: clone the repo into the Linux filesystem (e.g. git clone <repo-url> ~/src/cae) and run the script there" \
      t_checkout || OK=0
  fi
  if [ "$OS" = Linux ]; then require "OCR system libraries (libGL, GLib)" "$(ocrlibs_cmd)" t_ocrlibs f_ocrlibs || OK=0; fi
  if require uv "curl -LsSf https://astral.sh/uv/install.sh | sh" t_uv f_uv; then
    # uv provides the interpreter: no system Python is needed.
    require "Python $PYV (via uv)" "uv python install $PYV" t_python f_python || OK=0
  else
    OK=0
  fi
  require "Node.js >= $NODE_MIN + npm" "install Node.js 22 (this script can put the official build in ~/.local)" t_node f_node \
    "Install Node.js 22 now? (official build into ~/.local, no root needed)" || OK=0
  if [ "$MODELS" = Local ]; then
    OLLAMA_FIX="curl -fsSL https://ollama.com/install.sh | sh"
    [ "$OS" = Darwin ] && OLLAMA_FIX="brew install ollama (or https://ollama.com/download)"
    if ! { require Ollama "$OLLAMA_FIX" t_ollama f_ollama &&
      require "Ollama running on :11434" "ollama serve (or start the Ollama service/app)" t_ollama_up f_ollama_up "Start Ollama now?" &&
      require "Model $LLM_MODEL pulled" "ollama pull $LLM_MODEL" t_model f_model "Pull $LLM_MODEL now? (several GB, once)"; }; then
      OK=0
    fi
  else
    # Copilot only: every AI step depends on the Copilot service. Warning only (sign-in happens in the UI).
    CODE=$(http_code https://api.githubcopilot.com)
    if [ -n "$CODE" ] && [ "$CODE" != 000 ]; then ok "GitHub Copilot API reachable" "HTTP $CODE"
    else status "[!]" "GitHub Copilot API not reachable (https://api.githubcopilot.com): check the network/proxy; AI steps will fail" "$C_WARN"; fi
    dim "Copilot only: sign in to Copilot in the app (Device Flow or a fine-grained PAT with 'Copilot Requests')."
  fi
else
  if require Docker "install Docker Desktop (macOS/WSL) or Docker Engine (https://get.docker.com)" t_docker f_docker; then
    if ! require "Docker engine running (Linux containers)" "start Docker Desktop / sudo systemctl start docker" t_engine f_engine "Start Docker now?"; then
      OK=0
      if docker info 2>&1 | grep -qi 'permission denied'; then
        dim "Your user cannot reach the Docker socket: sudo usermod -aG docker \$USER, then log out and in."
      fi
    fi
  else
    OK=0
  fi
fi
if [ "$OK" != 1 ]; then printf '\n%sFix the items above and run again.%s\n' "$C_WARN" "$C_OFF"; exit 1; fi

if [ "$SKIP_UPDATES" = 1 ]; then printf '\n%sSkipping the update check (--skip-updates).%s\n' "$C_DIM" "$C_OFF"; else check_updates; fi
[ "$SETUP_ONLY" = 0 ] && stop_running_environment
apply_updates

if [ "$MODE" = Dev ] && ! setup_project; then printf '\n%sFix the items above and run again.%s\n' "$C_WARN" "$C_OFF"; exit 1; fi
install_mantis_cli
if [ "$SETUP_ONLY" = 1 ]; then
  if OUT=$(cd "$ROOT" && dotnet restore CorporateActions.sln 2>&1); then ok ".NET packages" "dotnet restore"
  else status "[x]" ".NET packages (dotnet restore)" "$C_ERR"; show_tail "$OUT"; exit 1; fi
fi
[ "$CHECK_UPDATES" = 1 ] && check_project_updates

if [ "$SETUP_ONLY" = 1 ]; then
  AGAIN=$MODE
  [ "$MODE" = Dev ] && AGAIN="Dev $MODELS"
  printf '\n%sEnvironment ready for %s mode. Start it with: ./scripts/start.sh %s%s\n' "$C_OK" "$MODE" "$AGAIN" "$C_OFF"
  exit 0
fi

cd "$ROOT" || exit 1
if [ "$MODE" = Dev ]; then
  if [ "$MODELS" = Local ]; then DESC="local models + Copilot"; else DESC="Copilot only"; fi
  heading "Starting Aspire AppHost (Dev, $DESC, $DATA data). The dashboard URL (with login token) is printed below."
  printf 'MCP endpoint: http://localhost:%s/mcp (OAuth: the MCP client opens the browser to sign in; Account > Connected devices > Install in VS Code)\n' "${CAE_MCP_PORT:-8765}"
  exec dotnet run --project aspire/AppHost/Cae.AppHost.csproj --launch-profile http -- --mode Dev --data "$DATA" --models "$MODELS"
fi
heading "Starting Aspire AppHost (Prod). The dashboard URL (with login token) is printed below."
printf 'MCP endpoint: http://localhost:8088/mcp (OAuth: the MCP client opens the browser to sign in; Account > Connected devices > Install in VS Code)\n'
printf '%sFirst run builds 4 images and pulls the Llama model into the Ollama container: this takes a while.%s\n' "$C_WARN" "$C_OFF"
exec dotnet run --project aspire/AppHost/Cae.AppHost.csproj --launch-profile http -- --mode Prod
