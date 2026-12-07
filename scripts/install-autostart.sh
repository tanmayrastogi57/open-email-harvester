#!/usr/bin/env bash
# Install/remove the per-user Linux bridge service (no sudo required).
set -euo pipefail

unit_name=open-email-harvester-bridge.service
config_home=${XDG_CONFIG_HOME:-"$HOME/.config"}
unit_dir="$config_home/systemd/user"
unit_file="$unit_dir/$unit_name"
env_file="$config_home/open-email-harvester/bridge.env"

case ${1:-} in
  '') action=install ;;
  --uninstall) action=uninstall ;;
  --help|-h) printf 'Usage: bash %s [--uninstall]\n' "$0"; exit 0 ;;
  *) printf 'Usage: bash %s [--uninstall]\n' "$0" >&2; exit 2 ;;
esac
if (( $# > 1 )); then
  printf 'Expected at most one argument.\n' >&2
  exit 2
fi
if [[ $(uname -s) != Linux ]] || ! command -v systemctl >/dev/null; then
  printf 'This installer requires Linux with systemd.\n' >&2
  exit 1
fi
if ! systemctl --user show-environment >/dev/null; then
  printf 'No accessible systemd user manager. Run as your normal user from a Linux login session, not with sudo.\n' >&2
  exit 1
fi

if [[ $action == uninstall ]]; then
  if [[ -f $unit_file ]]; then
    systemctl --user disable --now "$unit_name"
    rm -- "$unit_file"
    systemctl --user daemon-reload
  fi
  printf 'Removed Linux autostart service: %s\n' "$unit_name"
  printf 'Local data and optional environment file were kept.\n'
  exit 0
fi

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
node=$(type -P node || true)
env_bin=$(type -P env || true)
if [[ -z $node || -z $env_bin || ! -x $node || ! -x $env_bin ]]; then
  printf 'Node.js 18+ and env must be on PATH.\n' >&2
  exit 1
fi
if ! "$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)'; then
  printf 'Node.js 18 or newer is required.\n' >&2
  exit 1
fi
if [[ ! -f $repo/server/bridge.js ]]; then
  printf 'Cannot find server/bridge.js in %s\n' "$repo" >&2
  exit 1
fi

# systemd expands percent specifiers in paths. ExecStart also expands dollars
# and interprets quoted arguments. Reject control characters in unit paths.
for value in "$repo" "$node" "$env_bin" "$env_file"; do
  if [[ $value != /* || $value == *[[:cntrl:]]* || $value == *'\'* || $value == *'"'* || $value == *' ' ]]; then
    printf 'Unsupported path for systemd unit: %s\n' "$value" >&2
    exit 1
  fi
done
escape_specifiers() { printf '%s' "${1//%/%%}"; }
escape_exec() {
  local value=${1//%/%%}
  printf '%s' "${value//\$/\$\$}"
}

mkdir -p -- "$unit_dir"
tmp=$(mktemp "$unit_dir/.oeh-bridge.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cat > "$tmp" <<UNIT
[Unit]
Description=Open Email Harvester local bridge

[Service]
Type=simple
WorkingDirectory=$(escape_specifiers "$repo")
EnvironmentFile=-$(escape_specifiers "$env_file")
ExecStart="$(escape_exec "$env_bin")" OEH_HOST=127.0.0.1 OEH_PORT=8765 "$(escape_exec "$node")" "$(escape_exec "$repo/server/bridge.js")"
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=default.target
UNIT
chmod 644 "$tmp"
mv -f -- "$tmp" "$unit_file"
systemctl --user daemon-reload
systemctl --user enable "$unit_name"
systemctl --user restart "$unit_name"
printf 'Enabled and started Linux autostart service: %s\n' "$unit_name"
printf 'Check health: curl -s http://127.0.0.1:8765/health\n'
printf 'View logs: journalctl --user -u %s -n 50 --no-pager\n' "$unit_name"
