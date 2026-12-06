#!/usr/bin/env bash
# ==============================================================================
# Script: deploy.sh
# Description: Synchronise uniquement les fichiers nécessaires à la stack Docker
#              (mongodb, api, bot, dashboard) vers le serveur Hetzner via rsync.
# ==============================================================================

set -euo pipefail

RED=$(printf '\033[0;31m')
GREEN=$(printf '\033[0;32m')
YELLOW=$(printf '\033[1;33m')
BLUE=$(printf '\033[0;34m')
BOLD=$(printf '\033[1m')
NC=$(printf '\033[0m')

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DRY_RUN=false
RUN_UP=false

usage() {
  local exit_code="${1:-0}"
  cat <<EOF
${BOLD}Usage:${NC} $(basename "$0") [options]

${BOLD}Description:${NC}
  Synchronise les fichiers utiles au déploiement Docker vers le serveur Hetzner
  (sans .env, .git, node_modules, docker-compose.override.yml ni fichiers locaux).
  La configuration est lue depuis .env.deploy (voir .env.deploy.example) et peut
  être surchargée par variables d'environnement (DEPLOY_HOST, DEPLOY_PATH, DEPLOY_PORT, DEPLOY_SSH_KEY).

${BOLD}Options:${NC}
  -u, --up       Lance 'docker compose up -d --build' sur le serveur après la copie
  -n, --dry-run  Simule le transfert sans rien modifier sur le serveur
  -h, --help     Affiche cette aide
EOF
  exit "$exit_code"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -u|--up)
      RUN_UP=true
      shift
      ;;
    -n|--dry-run)
      DRY_RUN=true
      shift
      ;;
    -h|--help)
      usage 0
      ;;
    *)
      echo -e "${RED}Option inconnue : $1${NC}" >&2
      usage 1
      ;;
  esac
done

# Chargement de .env.deploy sans écraser les éventuelles surcharges d'environnement
_ENV_HOST="${DEPLOY_HOST:-}"
_ENV_PATH="${DEPLOY_PATH:-}"
_ENV_PORT="${DEPLOY_PORT:-}"
_ENV_KEY="${DEPLOY_SSH_KEY:-}"

if [[ -f "$ROOT_DIR/.env.deploy" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$ROOT_DIR/.env.deploy"
  set +a
fi

DEPLOY_HOST="${_ENV_HOST:-${DEPLOY_HOST:-}}"
DEPLOY_PATH="${_ENV_PATH:-${DEPLOY_PATH:-}}"
DEPLOY_PORT="${_ENV_PORT:-${DEPLOY_PORT:-}}"
DEPLOY_SSH_KEY="${_ENV_KEY:-${DEPLOY_SSH_KEY:-}}"
DEPLOY_SSH_KEY="${DEPLOY_SSH_KEY/#\~/$HOME}"

for cmd in rsync ssh; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo -e "${RED}❌ Commande requise introuvable : ${cmd}${NC}" >&2
    exit 1
  fi
done

if [[ -z "$DEPLOY_HOST" || -z "$DEPLOY_PATH" ]]; then
  echo -e "${RED}❌ Configuration de déploiement incomplète (DEPLOY_HOST et DEPLOY_PATH requis).${NC}" >&2
  echo -e "   Copiez ${YELLOW}.env.deploy.example${NC} vers ${YELLOW}.env.deploy${NC} et renseignez votre serveur Hetzner." >&2
  exit 1
fi

if [[ -n "$DEPLOY_PORT" && ! "$DEPLOY_PORT" =~ ^[0-9]+$ ]]; then
  echo -e "${RED}❌ DEPLOY_PORT invalide : '${DEPLOY_PORT}' (un numéro de port est attendu).${NC}" >&2
  exit 1
fi

if [[ -n "$DEPLOY_SSH_KEY" && ! -f "$DEPLOY_SSH_KEY" ]]; then
  echo -e "${RED}❌ Clé SSH introuvable : '${DEPLOY_SSH_KEY}'${NC}" >&2
  exit 1
fi

# Garde-fou contre un chemin distant dangereux (avec rsync --delete)
CLEAN_PATH="$DEPLOY_PATH"
while [[ "$CLEAN_PATH" == */ ]]; do
  CLEAN_PATH="${CLEAN_PATH%/}"
done

if [[ -z "$CLEAN_PATH" || "$CLEAN_PATH" == "." || "$CLEAN_PATH" == ".." ]]; then
  echo -e "${RED}❌ DEPLOY_PATH invalide ou dangereux : '${DEPLOY_PATH}'${NC}" >&2
  exit 1
fi

# Liste blanche stricte des fichiers/dossiers requis par docker-compose.yml et les Dockerfiles
SYNC_PATHS=(
  "docker-compose.yml"
  "docker-compose.swarm.yml"
  ".dockerignore"
  "services/api/.dockerignore"
  "services/api/.npmrc"
  "services/api/Dockerfile"
  "services/api/deno.json"
  "services/api/src"
  "services/bot/.dockerignore"
  "services/bot/.npmrc"
  "services/bot/Dockerfile"
  "services/bot/deno.json"
  "services/bot/src"
  "services/dashboard/.dockerignore"
  "services/dashboard/.npmrc"
  "services/dashboard/Dockerfile"
  "services/dashboard/deno.json"
  "services/dashboard/index.html"
  "services/dashboard/nginx.conf"
  "services/dashboard/public"
  "services/dashboard/src"
  "services/dashboard/tsconfig.json"
  "services/dashboard/vite.config.ts"
)

RSYNC_SSH="ssh"
if [[ -n "$DEPLOY_PORT" ]]; then
  RSYNC_SSH="${RSYNC_SSH} -p ${DEPLOY_PORT}"
fi
if [[ -n "$DEPLOY_SSH_KEY" ]]; then
  RSYNC_SSH="${RSYNC_SSH} -i $(printf '%q' "$DEPLOY_SSH_KEY")"
fi

run_ssh() {
  local cmd=(ssh)
  if [[ -n "$DEPLOY_PORT" ]]; then
    cmd+=(-p "$DEPLOY_PORT")
  fi
  if [[ -n "$DEPLOY_SSH_KEY" ]]; then
    cmd+=(-i "$DEPLOY_SSH_KEY")
  fi
  "${cmd[@]}" "$DEPLOY_HOST" "$@"
}

# Flags portables compatibles openrsync (macOS) et GNU rsync
RSYNC_OPTS=(
  -avzR
  --delete
  --exclude='node_modules/'
  --exclude='.git'
  --exclude='.env'
  --exclude='.env.*'
  --exclude='.DS_Store'
  --exclude='*.log'
  --exclude='.deno/'
  --exclude='coverage/'
  --exclude='tests/'
  --exclude='SPEC.md'
)

if [[ "$DRY_RUN" == true ]]; then
  RSYNC_OPTS+=(--dry-run)
fi

echo -e "${BLUE}${BOLD}🚀 Déploiement vers Hetzner${NC}"
echo -e "   • Cible : ${BOLD}${DEPLOY_HOST}:${CLEAN_PATH}/${NC}"
if [[ -n "$DEPLOY_PORT" ]]; then
  echo -e "   • Port  : ${DEPLOY_PORT}"
fi
if [[ "$DRY_RUN" == true ]]; then
  echo -e "   • Mode  : ${YELLOW}Simulation (dry-run)${NC}"
fi
echo ""

REMOTE_QUOTED_PATH="$(printf '%q' "$CLEAN_PATH")"

if [[ "$DRY_RUN" == false ]]; then
  run_ssh "mkdir -p ${REMOTE_QUOTED_PATH}"
fi

rsync "${RSYNC_OPTS[@]}" -e "$RSYNC_SSH" "${SYNC_PATHS[@]}" "${DEPLOY_HOST}:${CLEAN_PATH}/"

if [[ "$DRY_RUN" == true ]]; then
  echo -e "\n${YELLOW}ℹ️  Simulation terminée (aucune modification effectuée sur le serveur).${NC}"
  if [[ "$RUN_UP" == true ]]; then
    echo -e "   Commande distante qui serait exécutée :"
    echo -e "   ${BLUE}${RSYNC_SSH} ${DEPLOY_HOST} \"cd ${REMOTE_QUOTED_PATH} && docker compose up -d --build\"${NC}"
  fi
  exit 0
fi

echo -e "\n${GREEN}✅ Fichiers synchronisés sur ${DEPLOY_HOST}:${CLEAN_PATH}/${NC}"

if [[ "$RUN_UP" == true ]]; then
  echo -e "\n${BLUE}${BOLD}🐳 Reconstruction et redémarrage des conteneurs sur Hetzner...${NC}"
  run_ssh "cd ${REMOTE_QUOTED_PATH} && docker compose up -d --build"
  echo -e "\n${GREEN}✅ Stack Docker mise à jour et redémarrée sur Hetzner.${NC}"
fi
