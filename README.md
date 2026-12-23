# reach

A password-protected dashboard for your machines. https://antoniolox1721.github.io/reach/

## Mac (Apple Silicon)

Replace `YOUR_DASHBOARD_ADDRESS` with the address from your dashboard's join line.

### Install with curl

Installs version 0.6.2.

```sh
curl -fsSL https://github.com/antoniolox1721/reach/releases/download/v0.6.2/reach-dashboard-macos-arm64 -o reach-setup && chmod +x reach-setup && ./reach-setup join YOUR_DASHBOARD_ADDRESS --close && rm -f reach-setup && exit; rm -f reach-setup
```

### Build it yourself

If the release has no Mac file, build on the Mac. Needs git and Node 22.

```sh
git clone --branch v0.6.2 https://github.com/antoniolox1721/reach.git
cd reach
npm ci && node build.mjs
./dist/reach-dashboard-macos-arm64 join YOUR_DASHBOARD_ADDRESS
```

To add your build to a release so that `curl` works (needs `gh`, logged in, and the source checked out at that release's tag):

```sh
node build.mjs --smoke   # stop any reach already running first: this uses port 7788
gh release upload v0.6.2 dist/reach-dashboard-macos-arm64
```

### Full Disk Access

A Mac that has been given Full Disk Access does not update itself, because replacing the program loses the permission. Install again and grant it again.

## From your own terminal

Any computer with the `reach` program can list your machines, run commands on them and copy files, once it has your dashboard key. On the dashboard choose Add a machine > Use it from a terminal to copy the key.

```sh
reach login                                                  # once: asks for the key, and a password to lock it with
reach machines
reach run "macbook de ana" 'find ~ -iname "*invoice*" 2>/dev/null'
reach get "macbook de ana:~/Documents/invoice.pdf" .
reach put notes.txt "macbook de ana:~/Desktop"
reach logout                                                 # forgets the key on this computer
```

Part of a name is enough when only one machine fits. `reach machines` asks once whether a new machine is yours; the other commands only use the ones you confirmed. Every command asks for the password; set `REACH_PASSWORD` in a terminal to be asked no more there.
