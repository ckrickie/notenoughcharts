#!/usr/bin/env bash
# Downloads IBKR's Client Portal Gateway into ~/clientportal.gw (Linux/WSL) and installs Java if needed.
# Start it with:  cd ~/clientportal.gw && bin/run.sh root/conf.yaml   then log in at https://localhost:5000
set -e
if ! command -v java >/dev/null; then echo "Installing Java (needs sudo)…"; sudo apt-get update -qq && sudo apt-get install -y -qq default-jre-headless unzip; fi
command -v unzip >/dev/null || sudo apt-get install -y -qq unzip
mkdir -p "$HOME/clientportal.gw" && cd "$HOME/clientportal.gw"
if [ ! -f bin/run.sh ]; then
  curl -fsSL -o gw.zip https://download2.interactivebrokers.com/portal/clientportal.gw.zip || { echo "Download failed — get it from https://www.interactivebrokers.com/docs/web-api/authentication/cpgw/installation-authentication and unzip into ~/clientportal.gw"; exit 1; }
  unzip -q -o gw.zip && rm gw.zip && chmod +x bin/run.sh
fi
echo "✓ Gateway ready in ~/clientportal.gw"
echo "Run:   cd ~/clientportal.gw && bin/run.sh root/conf.yaml"
echo "Login: https://localhost:5000 (browser on Windows works through WSL)"
echo "Then:  IBKR_GATEWAY=https://localhost:5000 node ~/notenoughcharts/server/server.mjs"
