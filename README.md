# reach

A password-protected dashboard for your machines. https://antoniolox1721.github.io/reach/

## Mac (Apple Silicon)

Replace `YOUR_DASHBOARD_ADDRESS` with the address from your dashboard's join line.

### Install with curl

Needs a release that includes `reach-dashboard-macos-arm64`.

```sh
curl -fsSL https://github.com/antoniolox1721/reach/releases/latest/download/reach-dashboard-macos-arm64 -o reach-setup && chmod +x reach-setup && ./reach-setup join YOUR_DASHBOARD_ADDRESS; rm -f reach-setup
```

### Build it yourself

If the release has no Mac file, build on the Mac. Needs git and Node 22.

```sh
git clone https://github.com/antoniolox1721/reach.git
cd reach
npm ci && node build.mjs
./dist/reach-dashboard-macos-arm64 join YOUR_DASHBOARD_ADDRESS
```

To add your build to a release so that `curl` works (needs `gh`, logged in, and the source checked out at that release's tag):

```sh
node build.mjs --smoke   # stop any reach already running first: this uses port 7788
gh release upload vX.Y.Z dist/reach-dashboard-macos-arm64
```

### Full Disk Access

A Mac that has been given Full Disk Access does not update itself, because replacing the program loses the permission. Install again and grant it again.
