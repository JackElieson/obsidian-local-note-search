#!/bin/bash
# Test the plugin in a separate, hidden copy of Obsidian against dummy notes.
#
#   dev/run-tests.sh                        plumbing test against a stand-in for Ollama
#   MODEL=embeddinggemma dev/run-tests.sh   same checks plus meaning searches, against
#                                           the real Ollama on this machine
#                                           (answers come from qwen3.8:27b, or from
#                                           ANSWER_MODEL=<name>)
#   KEEP=1 dev/run-tests.sh                 keep dev/.run afterwards for a look
#
# Nothing here touches your own Obsidian: the copy gets its own config folder and
# its own invisible display, and it only ever opens ../test-vault, which is
# rebuilt from dev/fixture-notes on every run.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
RUN="$HERE/.run"
VAULT="$ROOT/test-vault"
DISPLAY_NUM=77
STUB_PORT=11477

if [ -e "/tmp/.X11-unix/X$DISPLAY_NUM" ]; then
  echo "display :$DISPLAY_NUM is already in use (is another test run going?)" >&2
  exit 2
fi

rm -rf "$RUN" "$VAULT"
mkdir -m 700 "$RUN"
mkdir -p "$RUN/config/obsidian" "$VAULT/.obsidian/plugins/local-note-search"
cp -r "$HERE/fixture-notes/." "$VAULT/"
cp "$ROOT"/{manifest.json,main.js,styles.css} "$VAULT/.obsidian/plugins/local-note-search/"
cat > "$RUN/config/obsidian/obsidian.json" <<EOF
{"vaults":{"7e57da7a7e57da7a":{"path":"$VAULT","ts":1796572000000,"open":true}},"updateDisabled":true}
EOF

# An X display nobody can see. It is reachable only through a private socket
# file and a random key, both inside dev/.run.
xauth -f "$RUN/xauth" add ":$DISPLAY_NUM" . "$(mcookie)" 2>/dev/null
Xvnc ":$DISPLAY_NUM" -geometry 1400x900 -depth 24 -SecurityTypes None \
  -rfbunixpath "$RUN/vnc.sock" -rfbunixmode 0600 -auth "$RUN/xauth" -nolisten tcp \
  >"$RUN/xvnc.log" 2>&1 &
XVNC=$!
STUB=""
if [ -z "${MODEL:-}" ]; then
  python3 "$HERE/stub-ollama.py" "$STUB_PORT" "$RUN/stub.log" &
  STUB=$!
  OLLAMA_URL="http://127.0.0.1:$STUB_PORT"
else
  OLLAMA_URL="${OLLAMA_URL:-http://127.0.0.1:11434}"
fi
cleanup() {
  kill $XVNC $STUB 2>/dev/null
  wait 2>/dev/null
  [ -n "${KEEP:-}" ] || rm -rf "$RUN"
}
trap cleanup EXIT

for _ in $(seq 50); do [ -e "/tmp/.X11-unix/X$DISPLAY_NUM" ] && break; sleep 0.1; done
if ! kill -0 $XVNC 2>/dev/null; then
  echo "the hidden display did not start:" >&2; cat "$RUN/xvnc.log" >&2; exit 2
fi

DISPLAY=":$DISPLAY_NUM" XAUTHORITY="$RUN/xauth" RUN_DIR="$RUN" OLLAMA_URL="$OLLAMA_URL" \
  STUB_LOG="$RUN/stub.log" SHOTS="$HERE/shots" MODEL="${MODEL:-}" \
  node "${SCRIPT:-$HERE/tests.mjs}"
