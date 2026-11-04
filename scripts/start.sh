#!/usr/bin/env bash
# Starts the Corporate Actions Agent with .NET Aspire (Linux / WSL / macOS).
# Usage: ./scripts/start.sh [Dev|Prod] [Clean|Initial]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
MODE="${1:-}"
DATA="${2:-}"

if [[ -z "$MODE" ]]; then
  echo "Which environment do you want to start?"
  echo "  [1] Development       - SQLite, services run natively (dotnet / uv / npm), host Ollama"
  echo "  [2] Production-style  - everything in Docker containers, PostgreSQL, SeaweedFS (S3), Ollama container"
  read -r -p "Choose 1 or 2 [1]: " ANSWER
  [[ "$ANSWER" == "2" ]] && MODE="Prod" || MODE="Dev"
fi
if [[ "$MODE" == "Dev" && -z "$DATA" ]]; then
  echo "Which data do you want to start with?"
  echo "  [1] No data       - empty environment: no documents, no golden records, no runs (recreated at every start)"
  echo "  [2] Initial data  - the 8 sample notices + default golden records (persistent, keeps your previous work)"
  read -r -p "Choose 1 or 2 [2]: " ANSWER
  [[ "$ANSWER" == "1" ]] && DATA="Clean" || DATA="Initial"
fi

check() { if eval "$2" >/dev/null 2>&1; then echo "  [ok] $1"; else echo "  [x]  $1 -> $3"; FAILED=1; fi; }
FAILED=0
echo "Checking prerequisites for $MODE mode..."
check ".NET 10 SDK" "dotnet --list-sdks | grep -q '^10\.'" "https://dot.net/download"
if [[ "$MODE" == "Dev" ]]; then
  check "uv" "uv --version" "curl -LsSf https://astral.sh/uv/install.sh | sh"
  check "npm" "npm --version" "install Node.js 22"
  check "Ollama on :11434" "curl -sf http://localhost:11434/api/tags" "install Ollama and run 'ollama serve'"
else
  check "Docker" "docker info" "install Docker Engine / Docker Desktop"
fi
[[ "$FAILED" == "1" ]] && { echo "Fix the items above and run again."; exit 1; }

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
stop_running_environment

cd "$ROOT"
if [[ "$MODE" == "Dev" ]]; then
  exec dotnet run --project aspire/AppHost/Cae.AppHost.csproj --launch-profile http -- --mode "$MODE" --data "$DATA"
fi
exec dotnet run --project aspire/AppHost/Cae.AppHost.csproj --launch-profile http -- --mode "$MODE"
