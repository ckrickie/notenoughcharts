#!/usr/bin/env bash
# Installs the `nec` command and the OpenClaw skill for NotEnoughCharts paper trading.
# Run from the repo folder:  bash scripts/install-openclaw.sh
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$major" -lt 22 ]; then echo "Node 22+ is required (found: $(node -v 2>/dev/null || echo none)). Install it, e.g.: curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs"; exit 1; fi
mkdir -p "$HOME/.local/bin"
printf '#!/usr/bin/env bash\nexec node "%s/bin/nec.mjs" "$@"\n' "$REPO" > "$HOME/.local/bin/nec"
chmod +x "$HOME/.local/bin/nec"
SKILLS="${OPENCLAW_SKILLS:-$HOME/.openclaw/workspace/skills}"
mkdir -p "$SKILLS"
cp -r "$REPO/openclaw/notenoughcharts-paper" "$SKILLS/"
echo "✓ nec installed to ~/.local/bin/nec (make sure ~/.local/bin is on PATH)"
echo "✓ skill copied to $SKILLS/notenoughcharts-paper"
echo "Next: start the server with  node $REPO/server/server.mjs  and open http://localhost:8787"
echo "Then check the skill loaded:  openclaw skills list | grep notenoughcharts"
