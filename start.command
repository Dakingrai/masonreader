#!/bin/bash
# Double-click to start paper-reader (macOS). Installs dependencies the first time,
# then runs the server and the app and opens http://localhost:5173. Close the window to stop.
cd "$(dirname "$0")" || exit 1

export NVM_DIR="$HOME/.nvm"
if [ -s "$NVM_DIR/nvm.sh" ]; then . "$NVM_DIR/nvm.sh"; nvm use 22 >/dev/null 2>&1; fi

if ! command -v node >/dev/null; then
  echo "Node.js is not installed. Install Node 22.13 or later, then run this again."
  read -r -p "Press Return to close"; exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)'; then
  echo "paper-reader needs Node 22.13 or later; this is $(node -v)."
  read -r -p "Press Return to close"; exit 1
fi

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created .env."
elif grep -qx 'PAPER_READER_PROVIDER=mock' .env && [ ! -f .paper-reader-env-v2 ]; then
  # an earlier version of this script turned on mock answers; real answers can now come from Claude Code
  sed -i '' 's/^PAPER_READER_PROVIDER=mock$/# PAPER_READER_PROVIDER=mock  (turned off: Claude Code or ANTHROPIC_API_KEY answers now)/' .env
  echo "Mock answers are off now: questions go to Claude Code (your Claude subscription) or your API key."
fi
touch .paper-reader-env-v2

# Claude answers through Claude Code, signed in with your Claude subscription, when it is installed
CLAUDE_BIN="$(command -v claude || ls "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude 2>/dev/null | head -1)"
if [ -n "$CLAUDE_BIN" ]; then
  echo "Claude answers through Claude Code ($CLAUDE_BIN), using your Claude subscription."
  echo "If it is not signed in yet: open a new Terminal window, run  claude  and sign in."
else
  echo "Claude Code is not installed. To answer with your Claude subscription, install it from"
  echo "https://code.claude.com and sign in once; or put an API key in ANTHROPIC_API_KEY in .env."
fi

# install on the first run, and again whenever the dependencies changed (package-lock.json is newer)
if [ ! -f node_modules/.package-lock.json ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  echo "Installing dependencies…"
  npm install --no-audit --no-fund || { read -r -p "npm install failed. Press Return to close"; exit 1; }
fi

( sleep 8; open "http://localhost:5173" ) &
npm run dev
