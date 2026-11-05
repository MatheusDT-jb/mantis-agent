#!/usr/bin/env bash
# shellcheck disable=SC2086,SC2016  # word splitting of space-separated id/name lists is intended
# Destroys the Mantis environment of this repository (Linux / WSL / macOS).
#
# Usage: ./scripts/destroy.sh [options]
#   Takes everything down, in this order (each part can be kept with a --keep-* option):
#   1. Processes: the Aspire AppHost and everything it started (DCP, dashboard, backend, worker, frontend), leftover
#      services of this repo, programs running from inside the repo (.venv, node_modules, bin), the shared .NET build
#      servers (when bin/obj are deleted) and the host Ollama (--keep-ollama).
#   2. Production-style containers (label cae.app=corporate-actions-agent) and their now-empty networks.
#   3. Docker volumes declared in the AppHost: PostgreSQL, S3 store, Ollama models, backend data, Copilot home.
#   4. Docker images built from this repo's Dockerfiles. Pulled images (postgres, seaweedfs, ollama) are kept.
#   5. Local data: the data/ folder (SQLite database, blobs, clean profiles, keys).
#   6. The encryption master key in the AppHost user secrets, when both the data and the volumes go (crypto-shredding).
#   7. Project dependencies and build outputs: ai-worker/.venv, frontend/node_modules, frontend/dist, bin/obj, caches.
#   8. The global `mantis` command when it was installed from this checkout (--keep-cli), and the Development app's
#      address file ~/.mantis/app.json when no app runs anymore. The CLI's sign-ins and saved address are kept.
#   Machine-wide caches (NuGet, uv, Hugging Face, Copilot runtime, Ollama models) and other installed tools are not
#   touched.
#   The plan is shown first and nothing changes until you type "destroy" (or pass --yes).
# Options:
#   -n, --dry-run      show what would be destroyed and exit
#   -y, --yes          do not ask for confirmation
#   --keep-volumes  --keep-images  --keep-data  --keep-deps  --keep-ollama  --keep-cli
#   -h, --help         show this help
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DRY_RUN=0 YES=0 KEEP_VOLUMES=0 KEEP_IMAGES=0 KEEP_DATA=0 KEEP_DEPS=0 KEEP_OLLAMA=0 KEEP_CLI=0
usage() { sed -n '3,/^set -u/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
for arg in "$@"; do
  case "$arg" in
    -n | --dry-run | -DryRun | -WhatIf) DRY_RUN=1 ;;
    -y | --yes | -Yes) YES=1 ;;
    --keep-volumes | -KeepVolumes) KEEP_VOLUMES=1 ;;
    --keep-images | -KeepImages) KEEP_IMAGES=1 ;;
    --keep-data | -KeepData) KEEP_DATA=1 ;;
    --keep-deps | -KeepDeps) KEEP_DEPS=1 ;;
    --keep-ollama | -KeepOllama) KEEP_OLLAMA=1 ;;
    --keep-cli | -KeepCli) KEEP_CLI=1 ;;
    -h | --help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then
  C_OK=$'\033[32m' C_WARN=$'\033[33m' C_INFO=$'\033[36m' C_DIM=$'\033[90m' C_OFF=$'\033[0m'
else
  C_OK="" C_WARN="" C_INFO="" C_DIM="" C_OFF=""
fi
status() { printf '  %s%-6s%s%s\n' "${3:-}" "$1" "$2" "$C_OFF"; }
heading() { printf '\n%s%s%s\n' "$C_INFO" "$1" "$C_OFF"; }
dim() { printf '          %s%s%s\n' "$C_DIM" "$1" "$C_OFF"; }
OS=$(uname -s)

# ---- Processes ------------------------------------------------------------------------------------------------------
# Parallel arrays (bash 3.2 has no associative arrays): P_IDS[i] is stopped because of P_WHY[i].
P_IDS=() P_WHY=()
PROTECTED=" "
pid=$$
while [ -n "$pid" ] && [ "$pid" != 0 ] && [ "$pid" != 1 ]; do # never this script or its ancestors
  PROTECTED="$PROTECTED$pid "
  pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
done
known() { case " ${P_IDS[*]:-} " in *" $1 "*) return 0 ;; esac; return 1; }
add_pid() { # add_pid PID REASON
  case "$PROTECTED" in *" $1 "*) return ;; esac
  [ "$1" = "$$" ] && return
  known "$1" || { P_IDS+=("$1"); P_WHY+=("$2"); }
}
add_matches() { local p; for p in $(pgrep -f "$1" 2>/dev/null); do add_pid "$p" "$2"; done; }
comm_of() { ps -o comm= -p "$1" 2>/dev/null | sed 's#.*/##'; }
args_of() { ps -o args= -p "$1" 2>/dev/null; }

ROOT_RE=$(printf '%s' "$ROOT" | sed 's/[][\.*^$()+?{}|]/\\&/g')
# Every rule is scoped to this checkout (its path in the command line), so environments of other clones are left alone.
add_matches "${ROOT_RE}.*Cae\.AppHost|Cae\.AppHost.*${ROOT_RE}" "Aspire AppHost"
add_matches "${ROOT_RE}.*Cae\.Backend|Cae\.Backend.*${ROOT_RE}" "backend"
add_matches "${ROOT_RE}/(ai-worker/\.venv|frontend/node_modules|backend/[^ ]+/bin|aspire/[^ ]+/bin)/" "runs from the repo"
# Launchers of this repo's AppHost ("dotnet run", "aspire run") whose command line may hold only a relative path.
for ((i = 0; i < ${#P_IDS[@]}; i++)); do
  [ "${P_WHY[i]}" = "Aspire AppHost" ] || continue
  parent=$(ps -o ppid= -p "${P_IDS[i]}" 2>/dev/null | tr -d ' ')
  while [ -n "$parent" ] && [ "$parent" != 1 ]; do
    case "$(comm_of "$parent")" in dotnet | aspire) ;; *) break ;; esac
    case "$(args_of "$parent")" in *Cae.AppHost* | *" run"*) add_pid "$parent" "Aspire AppHost" ;; *) break ;; esac
    parent=$(ps -o ppid= -p "$parent" 2>/dev/null | tr -d ' ')
  done
done
# Aspire's orchestrator (DCP) watches the AppHost with --monitor <pid> and owns the dashboard and every service.
for ((i = 0; i < ${#P_IDS[@]}; i++)); do
  [ "${P_WHY[i]}" = "Aspire AppHost" ] && add_matches "dcp.* --monitor ${P_IDS[i]}( |$)" "Aspire orchestrator (DCP)"
done
OLLAMA_SERVICE=0
if [ "$KEEP_OLLAMA" = 0 ]; then
  if [ -d /run/systemd/system ] && systemctl is-active --quiet ollama 2>/dev/null; then OLLAMA_SERVICE=1; fi
  for p in $(pgrep -x ollama 2>/dev/null) $(pgrep -x Ollama 2>/dev/null) $(pgrep -f 'ollama_llama_server' 2>/dev/null); do add_pid "$p" "host Ollama"; done
fi
# Everything started by the processes above.
i=0
while [ "$i" -lt "${#P_IDS[@]}" ]; do
  for c in $(pgrep -P "${P_IDS[i]}" 2>/dev/null); do add_pid "$c" "started by $(comm_of "${P_IDS[i]}")"; done
  i=$((i + 1))
done

# ---- Docker ---------------------------------------------------------------------------------------------------------
DOCKER=0 DOCKER_UP=0
CONTAINERS="" NETWORKS="" VOLUMES="" IMAGES="" IMAGE_NAMES=""
VOLUME_NAMES=$(grep -oE 'With(Data)?Volume\("[^"]+"' "$ROOT/aspire/AppHost/AppHost.cs" | sed -E 's/.*"([^"]+)"/\1/' | sort -u)
BUILD_NAMES=$(grep -oE 'AddDockerfile\("[^"]+"' "$ROOT/aspire/AppHost/AppHost.cs" | sed -E 's/.*"([^"]+)"/\1/' | sort -u)
in_list() { printf '%s\n' "$2" | grep -qxF "$1"; }
if command -v docker >/dev/null 2>&1; then
  DOCKER=1
  docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 && DOCKER_UP=1
fi
if [ "$DOCKER_UP" = 1 ]; then
  CONTAINERS=$(docker ps -aq --filter label=cae.app=corporate-actions-agent 2>/dev/null)
  CONTAINER_NAMES=$(docker ps -a --filter label=cae.app=corporate-actions-agent --format '{{.Names}}' 2>/dev/null | paste -sd, -)
  for c in $CONTAINERS; do
    NETWORKS="$NETWORKS $(docker inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$c" 2>/dev/null)"
  done
  NETWORKS=$(printf '%s\n' $NETWORKS | grep -vxE 'bridge|host|none|' | sort -u)
  if [ "$KEEP_VOLUMES" = 0 ]; then
    EXISTING=$(docker volume ls --format '{{.Name}}' 2>/dev/null)
    for v in $VOLUME_NAMES; do in_list "$v" "$EXISTING" && VOLUMES="$VOLUMES $v"; done
  fi
  if [ "$KEEP_IMAGES" = 0 ]; then
    # Images built from this repo: named after the AppHost's Dockerfile resources ("worker", "backend", ...). They are
    # removed by name:tag (untag), so an image that also carries an unrelated tag survives under that tag.
    while IFS='|' read -r name id; do
      [ -z "$id" ] && continue
      repo=${name%:*}
      if in_list "${repo##*/}" "$BUILD_NAMES"; then case "$name" in *"<none>"*) IMAGES="$IMAGES $id" ;; *) IMAGES="$IMAGES $name" ;; esac; IMAGE_NAMES="$IMAGE_NAMES $name"; fi
    done <<EOF
$(docker image ls --no-trunc --format '{{.Repository}}:{{.Tag}}|{{.ID}}' 2>/dev/null)
EOF
  fi
fi

# ---- Files ----------------------------------------------------------------------------------------------------------
DATA_DIRS="" DEP_DIRS=""
[ "$KEEP_DATA" = 0 ] && [ -d "$ROOT/data" ] && DATA_DIRS="$ROOT/data"
if [ "$KEEP_DEPS" = 0 ]; then
  DEP_LIST=$(
    for d in ai-worker/.venv ai-worker/.pytest_cache ai-worker/.ruff_cache ai-worker/.mypy_cache ai-worker/.eval \
      frontend/node_modules frontend/dist frontend/.vite; do echo "$ROOT/$d"; done
    find "$ROOT/backend" "$ROOT/aspire" -maxdepth 3 -name '*.csproj' 2>/dev/null | while IFS= read -r p; do
      echo "$(dirname "$p")/bin"; echo "$(dirname "$p")/obj"
    done
    find "$ROOT/ai-worker" -path "$ROOT/ai-worker/.venv" -prune -o -type d -name __pycache__ -print 2>/dev/null
  )
  DEP_DIRS=$(printf '%s\n' "$DEP_LIST" | while IFS= read -r d; do [ -n "$d" ] && [ -e "$d" ] && echo "$d"; done | sort -u)
fi
# Encryption master key (planning/10, section 1.6): only shredded when nothing encrypted with it is kept.
SECRETS_ID=$(sed -n 's:.*<UserSecretsId>\(.*\)</UserSecretsId>.*:\1:p' "$ROOT/aspire/AppHost/Cae.AppHost.csproj" | head -n1)
SECRETS_FILE="${HOME}/.microsoft/usersecrets/${SECRETS_ID}/secrets.json"
HAS_MASTER_KEY=0 SHRED_KEY=0
[ -n "$SECRETS_ID" ] && [ -f "$SECRETS_FILE" ] && grep -q '"Parameters:cae-master-key"' "$SECRETS_FILE" && HAS_MASTER_KEY=1
[ "$HAS_MASTER_KEY" = 1 ] && [ "$KEEP_DATA" = 0 ] && [ "$KEEP_VOLUMES" = 0 ] && SHRED_KEY=1
HAS_BINOBJ=0
printf '%s\n' "$DEP_DIRS" | grep -qE '/(bin|obj)$' && HAS_BINOBJ=1
# The global `mantis` command: removed only when it runs this checkout's code (start.sh reinstalls it).
CLI_INSTALLED=0 CLI_OTHER="" REMOVE_CLI=0
if command -v uv >/dev/null 2>&1; then
  RECEIPT="$(uv tool dir 2>/dev/null)/mantis/uv-receipt.toml"
  if [ -f "$RECEIPT" ]; then
    if grep -qF "editable = \"$ROOT/ai-worker\"" "$RECEIPT"; then CLI_INSTALLED=1
    else CLI_OTHER=$(sed -n 's/.*editable = "\([^"]*\)".*/\1/p' "$RECEIPT" | head -n 1); fi
  fi
fi
[ "$CLI_INSTALLED" = 1 ] && [ "$KEEP_CLI" = 0 ] && REMOVE_CLI=1
# The Development app's address for the CLI: stale once the backend that wrote it is gone.
APP_FILE="${MANTIS_HOME:-$HOME/.mantis}/app.json"
STALE_APP_FILE=0
if [ -f "$APP_FILE" ]; then
  WRITER=$(sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' "$APP_FILE" | head -n 1)
  if [ -z "$WRITER" ] || ! kill -0 "$WRITER" 2>/dev/null || known "$WRITER"; then STALE_APP_FILE=1; fi
fi

# ---- Plan -----------------------------------------------------------------------------------------------------------
count() { printf '%s\n' "$1" | grep -c .; }
heading "Destroy plan for $ROOT:"
TOTAL=0
if [ "${#P_IDS[@]}" -gt 0 ]; then
  status "[x]" "Processes (${#P_IDS[@]})" "$C_WARN"
  printf '%s\n' "${P_WHY[@]}" | awk '!seen[$0]++' | while IFS= read -r reason; do
    list=""
    for ((i = 0; i < ${#P_IDS[@]}; i++)); do [ "${P_WHY[i]}" = "$reason" ] && list="$list, $(comm_of "${P_IDS[i]}") (${P_IDS[i]})"; done
    dim "$reason: ${list#, }"
  done
  TOTAL=$((TOTAL + ${#P_IDS[@]}))
else
  status "[--]" "Processes: none running" "$C_DIM"
fi
[ "$OLLAMA_SERVICE" = 1 ] && { dim "+ stop the ollama system service (sudo systemctl stop ollama)"; TOTAL=$((TOTAL + 1)); }
[ "$HAS_BINOBJ" = 1 ] && dim "+ shut down the shared .NET build servers (they lock bin/obj)"

if [ "$DOCKER" = 0 ]; then
  status "[--]" "Docker: not installed (no containers, volumes or images)" "$C_DIM"
elif [ "$DOCKER_UP" = 0 ]; then
  status "[!]" "Docker engine is not running: containers, volumes and images cannot be checked or removed (start it and run again)" "$C_WARN"
else
  if [ -n "$CONTAINERS" ]; then status "[x]" "Containers ($(count "$CONTAINERS")): $CONTAINER_NAMES" "$C_WARN"; else status "[--]" "Containers: none" "$C_DIM"; fi
  [ -n "$NETWORKS" ] && status "[x]" "Networks: $(printf '%s ' $NETWORKS)" "$C_WARN"
  if [ "$KEEP_VOLUMES" = 1 ]; then status "[--]" "Volumes: kept (--keep-volumes)" "$C_DIM"
  elif [ -n "${VOLUMES// /}" ]; then status "[x]" "Volumes ($(count "$(printf '%s\n' $VOLUMES)")):$VOLUMES" "$C_WARN"
  else status "[--]" "Volumes: none of $(printf '%s ' $VOLUME_NAMES)exist" "$C_DIM"; fi
  if [ "$KEEP_IMAGES" = 1 ]; then status "[--]" "Images: kept (--keep-images)" "$C_DIM"
  elif [ -n "${IMAGES// /}" ]; then status "[x]" "Images ($(count "$(printf '%s\n' $IMAGES)")):$IMAGE_NAMES" "$C_WARN"
  else status "[--]" "Images: none built" "$C_DIM"; fi
  TOTAL=$((TOTAL + $(count "$CONTAINERS") + $(count "$(printf '%s\n' $VOLUMES)") + $(count "$(printf '%s\n' $IMAGES)")))
fi
if [ "$KEEP_DATA" = 1 ]; then status "[--]" "Data: kept (--keep-data)" "$C_DIM"
elif [ -n "$DATA_DIRS" ]; then status "[x]" "Data: data/ (SQLite database, blobs, clean profiles, keys)" "$C_WARN"; TOTAL=$((TOTAL + 1))
else status "[--]" "Data: no data/ folder" "$C_DIM"; fi
if [ "$SHRED_KEY" = 1 ]; then status "[x]" "Master key: removed from the AppHost user secrets (encrypted copies left anywhere become unreadable)" "$C_WARN"; TOTAL=$((TOTAL + 1))
elif [ "$HAS_MASTER_KEY" = 1 ]; then status "[--]" "Master key: kept (data or volumes encrypted with it are kept)" "$C_DIM"; fi
if [ "$KEEP_DEPS" = 1 ]; then status "[--]" "Dependencies: kept (--keep-deps)" "$C_DIM"
elif [ -n "$DEP_DIRS" ]; then
  status "[x]" "Dependencies and build outputs ($(count "$DEP_DIRS") folders)" "$C_WARN"
  dim "$(printf '%s\n' "$DEP_DIRS" | sed "s#^$ROOT/##" | paste -sd, - | sed 's/,/, /g')"
  TOTAL=$((TOTAL + $(count "$DEP_DIRS")))
else status "[--]" "Dependencies: none installed" "$C_DIM"; fi
if [ "$REMOVE_CLI" = 1 ]; then status "[x]" "mantis command: uninstalled (start.sh installs it again)" "$C_WARN"; TOTAL=$((TOTAL + 1))
elif [ "$CLI_INSTALLED" = 1 ]; then status "[--]" "mantis command: kept (--keep-cli)" "$C_DIM"
elif [ -n "$CLI_OTHER" ]; then status "[--]" "mantis command: kept (installed from another checkout: $CLI_OTHER)" "$C_DIM"
else status "[--]" "mantis command: not installed" "$C_DIM"; fi
[ "$STALE_APP_FILE" = 1 ] && { status "[x]" "CLI discovery file: $APP_FILE (the Development app's address)" "$C_WARN"; TOTAL=$((TOTAL + 1)); }

if [ "$TOTAL" -eq 0 ]; then printf '\n%sNothing to destroy.%s\n' "$C_OK" "$C_OFF"; exit 0; fi
if [ "$DRY_RUN" = 1 ]; then printf '\n%sDry run: nothing was changed.%s\n' "$C_OK" "$C_OFF"; exit 0; fi
if [ "$YES" = 0 ]; then
  ANSWER=""
  read -r -p $'\nThis cannot be undone. Type \'destroy\' to continue: ' ANSWER || true
  if [ "$ANSWER" != destroy ]; then printf '%sCancelled: nothing was changed.%s\n' "$C_WARN" "$C_OFF"; exit 1; fi
fi

# ---- Destroy --------------------------------------------------------------------------------------------------------
FAILED=0
if [ "$REMOVE_CLI" = 1 ]; then
  heading "Uninstalling the mantis command..."
  if OUT=$(uv tool uninstall mantis 2>&1); then status "[ok]" "mantis command uninstalled" "$C_OK"
  else status "[!]" "mantis command could not be uninstalled" "$C_WARN"; printf '%s\n' "$OUT" | tail -n 5 | sed 's/^/        /'; FAILED=$((FAILED + 1)); fi
fi
if [ "${#P_IDS[@]}" -gt 0 ] || [ "$OLLAMA_SERVICE" = 1 ]; then
  heading "Stopping processes..."
  # The AppHost first: DCP notices and shuts its resources down cleanly (containers included).
  DCPS=""
  for ((i = 0; i < ${#P_IDS[@]}; i++)); do
    case "${P_WHY[i]}" in
      "Aspire AppHost") kill "${P_IDS[i]}" 2>/dev/null ;;
      "Aspire orchestrator (DCP)") DCPS="$DCPS ${P_IDS[i]}" ;;
    esac
  done
  for _ in $(seq 1 60); do
    alive=0; for p in $DCPS; do kill -0 "$p" 2>/dev/null && alive=1; done
    [ "$alive" = 0 ] && break; sleep 0.5
  done
  for p in ${P_IDS[@]+"${P_IDS[@]}"}; do kill -9 "$p" 2>/dev/null; done
  if [ "$OLLAMA_SERVICE" = 1 ]; then sudo systemctl stop ollama || FAILED=$((FAILED + 1)); fi
  [ "$OS" = Darwin ] && [ "$KEEP_OLLAMA" = 0 ] && osascript -e 'quit app "Ollama"' >/dev/null 2>&1
  sleep 2
  LEFT=""; for p in ${P_IDS[@]+"${P_IDS[@]}"}; do kill -0 "$p" 2>/dev/null && LEFT="$LEFT $(comm_of "$p") ($p)"; done
  if [ -n "$LEFT" ]; then status "[!]" "Still running:$LEFT (owned by another user? try with sudo)" "$C_WARN"; FAILED=$((FAILED + 1))
  else status "[ok]" "${#P_IDS[@]} process(es) stopped" "$C_OK"; fi
fi
if [ "$HAS_BINOBJ" = 1 ] && command -v dotnet >/dev/null 2>&1; then
  dotnet build-server shutdown >/dev/null 2>&1
  status "[ok]" ".NET build servers shut down" "$C_OK"
fi

if [ "$DOCKER_UP" = 1 ] && [ -n "$CONTAINERS$NETWORKS${VOLUMES// /}${IMAGES// /}" ]; then
  heading "Removing Docker resources..."
  LEFT=$(docker ps -aq --filter label=cae.app=corporate-actions-agent 2>/dev/null)
  # shellcheck disable=SC2086  # container ids, one word each
  [ -n "$LEFT" ] && docker rm -f $LEFT >/dev/null 2>&1
  if [ -n "$(docker ps -aq --filter label=cae.app=corporate-actions-agent 2>/dev/null)" ]; then status "[!]" "Some containers could not be removed" "$C_WARN"; FAILED=$((FAILED + 1))
  elif [ -n "$CONTAINERS" ]; then status "[ok]" "$(count "$CONTAINERS") container(s) removed" "$C_OK"; fi
  for n in $NETWORKS; do
    [ "$(docker network inspect --format '{{len .Containers}}' "$n" 2>/dev/null)" = 0 ] && docker network rm "$n" >/dev/null 2>&1
  done
  [ -n "$NETWORKS" ] && status "[ok]" "Networks cleaned up" "$C_OK"
  for v in $VOLUMES; do
    docker volume rm -f "$v" >/dev/null 2>&1
    if docker volume inspect "$v" >/dev/null 2>&1; then status "[!]" "Volume $v could not be removed" "$C_WARN"; FAILED=$((FAILED + 1))
    else status "[ok]" "Volume $v removed" "$C_OK"; fi
  done
  for img in $IMAGES; do
    docker image rm "$img" >/dev/null 2>&1
    if docker image inspect "$img" >/dev/null 2>&1; then status "[!]" "Image $img could not be removed" "$C_WARN"; FAILED=$((FAILED + 1))
    else status "[ok]" "Image $img removed" "$C_OK"; fi
  done
fi

if [ -n "$DATA_DIRS$DEP_DIRS" ] || [ "$STALE_APP_FILE" = 1 ]; then
  heading "Deleting files..."
  if [ "$STALE_APP_FILE" = 1 ]; then
    rm -f "$APP_FILE"
    if [ -e "$APP_FILE" ]; then status "[!]" "$APP_FILE could not be deleted" "$C_WARN"; FAILED=$((FAILED + 1))
    else status "[ok]" "$APP_FILE deleted" "$C_OK"; fi
  fi
  while IFS= read -r d; do
    [ -z "$d" ] && continue
    rm -rf "$d" 2>/dev/null
    if [ -e "$d" ]; then status "[!]" "${d#"$ROOT"/} could not be fully deleted (permissions? files created by a container?)" "$C_WARN"; FAILED=$((FAILED + 1))
    else status "[ok]" "${d#"$ROOT"/} deleted" "$C_OK"; fi
  done <<EOF
$DATA_DIRS
$DEP_DIRS
EOF
fi

if [ "$SHRED_KEY" = 1 ]; then
  if python3 - "$SECRETS_FILE" <<'PY' 2>/dev/null || sed -i '/"Parameters:cae-master-key"/d' "$SECRETS_FILE"
import json, sys
p = sys.argv[1]
d = json.load(open(p, encoding='utf-8-sig'))
d.pop('Parameters:cae-master-key', None)
json.dump(d, open(p, 'w', encoding='utf-8'), indent=2)
PY
  then status "[ok]" "Master key removed (a new one is generated at the next start)" "$C_OK"
  else status "[!]" "Master key could not be removed from $SECRETS_FILE" "$C_WARN"; FAILED=$((FAILED + 1)); fi
fi

if [ "$FAILED" -gt 0 ]; then printf '\n%sDone with %s problem(s) - see above.%s\n' "$C_WARN" "$FAILED" "$C_OFF"; exit 1; fi
printf '\n%sEnvironment destroyed. Start again with ./scripts/start.sh (it reinstalls the dependencies and the mantis command and recreates the data).%s\n' "$C_OK" "$C_OFF"
