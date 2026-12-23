# CI only: does the Terminal window close after a good install, and stay after a failed one?
cp "$REACH_BIN" /tmp/reach-src; A=$(node -e "import('./docs/core.js').then(async c=>console.log(c.publicOf(await c.newSecret())))")
wins() { osascript -e 'tell application "Terminal" to get {id, tty of tab 1} of every window whose visible is true' 2>&1 || true; }
go() { echo "== $1"; osascript -e "tell application \"Terminal\" to do script \"cd /tmp && cp reach-src reach-setup && chmod +x reach-setup && ./reach-setup join $2 --close && rm -f reach-setup && exit; rm -f reach-setup\"" 2>&1; sleep 2; echo "open: $(wins)"; for i in $(seq 25); do sleep 1; curl -s http://127.0.0.1:7701/api/ping && break; done; echo; sleep 9; echo "after: $(wins)"; ls /tmp/reach-setup 2>&1; }
osascript -e 'tell application "Terminal" to activate' ; sleep 2; echo "start: $(wins)"
go bad not-an-address; go good $A; osascript -e 'tell application "Terminal" to get contents of tab 1 of every window' 2>&1 | tail -30
~/.reach/Reach.app/Contents/MacOS/reach stop; ~/.reach/Reach.app/Contents/MacOS/reach autostart off
