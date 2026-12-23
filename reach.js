#!/usr/bin/env node
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import nodeCrypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mqtt from 'mqtt';
import qrcode from 'qrcode-terminal';
import { Link, seal, unseal, channelKey, fleetBase, agentIdOf, newSecret, publicOf, checkPublic, checkBroker, newPairCode, pairWait, randId, b64u, newer, CHUNK, DEFAULT_BROKER } from './docs/core.js';
import { REMOTE, remote, prompter } from './remote.js';

if (!globalThis.crypto) globalThis.crypto = nodeCrypto.webcrypto;

// In the standalone executables build.mjs embeds the dashboard files and package info as these globals.
const PACKED = typeof __REACH_ASSETS__ !== 'undefined' ? __REACH_ASSETS__ : null;
const ROOT = PACKED ? path.dirname(process.execPath) : path.dirname(fileURLToPath(import.meta.url));
const PKG = PACKED ? __REACH_PKG__ : JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
if (PACKED) {
  // Set by the build banner for the bundled ws library; not meant for the commands we start.
  delete process.env.WS_NO_BUFFER_UTIL;
  delete process.env.WS_NO_UTF_8_VALIDATE;
}
const HOME_DIR = process.env.REACH_HOME || path.join(os.homedir(), '.reach');
const CONFIG = path.join(HOME_DIR, 'config.json');
// Where the program installs the copy of itself that runs in the background and at startup.
// On a Mac the program lives inside a small app bundle: macOS only asks for, and remembers, camera and screen
// permissions for something that has an Info.plist.
const MAC = process.platform === 'darwin';
const APP = path.join(HOME_DIR, 'Reach.app');
const INSTALLED = MAC ? path.join(APP, 'Contents', 'MacOS', 'reach') : path.join(HOME_DIR, 'bin', process.platform === 'win32' ? 'reach.exe' : 'reach');
// The program an update replaced is kept next to the new one, but never inside a Mac's app: it would be signed as a
// part of it, and removing it later would break the signature.
const SPARE = MAC ? path.join(HOME_DIR, 'reach') : INSTALLED;
const AGENT_LABEL = `com.${process.env.REACH_RUN_NAME || 'reach'}.client`;
const RUN_NAME = process.env.REACH_RUN_NAME || 'reach';
const REPO = process.env.REACH_RELEASES || 'https://github.com/antoniolox1721/reach/releases';
const RELEASES = REPO + '/latest/download/';
const UPDATE_EVERY = Number(process.env.REACH_UPDATE_EVERY) || 6 * 60 * 60 * 1000;
const TARGETS = ['windows-x64', 'linux-x64', 'linux-arm64'];
const RING = 1024 * 1024;
const MAX_JOBS = 30;
const READ_WINDOW = 16;

// ---------- config ----------

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error(`Cannot read ${CONFIG}: ${e.message}`);
  }
}

function saveConfig(cfg) {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  const tmp = CONFIG + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG);
}

function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--no-qr') flags.noQr = true;
    else if (a === '--no-open') flags.noOpen = true;
    else if (a === '--foreground') flags.foreground = true;
    else if (a === '--background') flags.background = true;
    else if (a === '--fresh') flags.fresh = true;
    else if (a === '--close') flags.close = true;
    else if (a === '--name' || a === '--broker' || a === '--port' || a === '--targets') flags[a.slice(2)] = argv[++i];
    else if (a === '-h' || a === '--help') flags.help = true;
    else rest.push(a);
  }
  return { flags, rest };
}

const HELP = `reach ${PKG.version} - see and control your machines from your own dashboard

The dashboard program opens your password-protected dashboard. From there you download
client programs. A client program only puts its machine on your dashboard.

  reach                 dashboard program: open the dashboard (stays in this window)
                        client program: put this machine on the dashboard, in the background,
                        now and every time the computer starts
  reach join <address>  put this machine on the dashboard with that address, in the background and
                        at every startup (the dashboard shows the full command to paste)
  reach stop            stop the background client
  reach autostart on|off   whether the client starts with the computer
  reach autoupdate on|off  whether the background client installs new versions by itself (default on)
  reach clients [folder]   make client programs again for the dashboard this computer is on (for example
                        after a new version); no new dashboard is made, so nothing you added is lost
  reach kit [folder]    prepare everything: a new dashboard for this computer (you only choose the
                        password) and client programs for Windows and Linux in the folder; asks first
                        when you already have a dashboard, since the machines on it stay behind
  reach pair            show a one-time code to add this machine to a dashboard, then stay online
  reach client          stay online without opening the dashboard (after this machine was added)
  reach name <name>     rename this machine

From your own terminal, after "reach login" (asks once for your dashboard key):
  reach machines                        list the machines on your dashboard
  reach run "<machine>" "<command>"     run a command there and show its output here
  reach get "<machine>:<file>" [here]   copy a file from there to this computer
  reach put <file> "<machine>:<place>"  copy a file from this computer to there
  reach logout                          forget the dashboard key on this computer

  --name <name>         name for this machine (saved)
  --broker <wss url>    use your own MQTT-over-WebSocket relay (saved)
  --port <number>       port for the local dashboard page (default 7700)
  --no-open             do not open the browser
  --foreground          client program: stay in this terminal instead of going to the background
  --no-qr               do not print QR codes
`;

// ---------- machine info ----------

function osLabel() {
  if (process.env.TERMUX_VERSION || (process.env.PREFIX || '').includes('com.termux')) return 'android';
  if (process.platform === 'linux' && /microsoft/i.test(os.release())) return 'wsl';
  return { win32: 'windows', darwin: 'mac' }[process.platform] || process.platform;
}

const ownTarget = () => `${{ win32: 'windows', darwin: 'macos' }[process.platform] || process.platform}-${process.arch}`;

function roots() {
  const out = [];
  if (process.platform === 'win32') {
    for (const l of 'CDEFGHIJKLMNOPQRSTUVWXYZAB') if (fs.existsSync(l + ':\\')) out.push(l + ':\\');
  } else {
    out.push('/');
  }
  for (const extra of [path.join(os.homedir(), 'storage', 'shared'), '/sdcard', '/mnt/c']) {
    try {
      fs.readdirSync(extra);
      out.push(extra);
    } catch {}
  }
  return out;
}

function userName() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

// macOS asks on the machine's own screen before a program may open Desktop, Documents, Downloads and
// similar folders, unless the program was given Full Disk Access. Looking at this folder never asks: it
// is simply refused without that access.
function fullDiskAccess() {
  if (process.platform !== 'darwin') return true;
  try {
    fs.readdirSync(path.join(os.homedir(), 'Library', 'Application Support', 'com.apple.TCC'));
    return true;
  } catch (e) {
    return e.code === 'ENOENT';
  }
}

// Whether commands can be given a real terminal on this machine, through the "script" tool. Every Mac has one.
let ptyTool;
const hasPty = () => (ptyTool ??= MAC || (process.platform === 'linux' && spawnSync('script', ['--version'], { stdio: 'ignore' }).status === 0));
// Apple's "script" refuses the socket that node uses for a program's input, so "cat" hands it over through a pipe.
// $0 is the shell and $1 the command. -l: a login shell, so that the PATH set up in .zprofile (Homebrew) counts.
const MAC_PTY = '{ cat <&3 2>/dev/null & } 3<&0 | exec /usr/bin/script -q /dev/null "$0" -lc "$1"';
// Inside a terminal, programs such as git would otherwise wait in a pager for keys nobody can press.
const PTY_ENV = { TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', SYSTEMD_PAGER: '' };
// A terminal made this way starts with no size, which makes shells cut their lines short.
const PTY_SIZE = 'stty cols 200 rows 50 2>/dev/null';
// "wsl" on its own (optionally with a distribution, user or folder), which opens a Linux shell.
const BARE_WSL = /^\s*wsl(?:\.exe)?((?:\s+(?:~|(?:--cd|-d|--distribution|-u|--user)\s+[^\s&|<>^"]+))*)\s*$/i;

// ---------- client: makes this machine reachable from the dashboard it belongs to ----------

class Reply {
  constructor(r, body) {
    this.r = r;
    this.body = body;
  }
}

const JPEG_END = Buffer.from([0xff, 0xd9]);

// ---------- ffmpeg: grabs the screen and camera. Fetched once into ~/.reach/bin when the machine has none. ----------

const FFMPEG = path.join(HOME_DIR, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
// A background service on a Mac does not see Homebrew in its PATH.
const ffmpegBin = () => [FFMPEG, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg'].find((f) => fs.existsSync(f)) || 'ffmpeg';
const hasFfmpeg = () => spawnSync(ffmpegBin(), ['-version'], { stdio: 'ignore', windowsHide: true, timeout: 5000 }).status === 0;
// The programs are attached once to a release tagged "ffmpeg" (a pre-release, so it is never "the latest").
const FFMPEG_URL = () => `${REPO}/download/ffmpeg/ffmpeg-${ownTarget()}${process.platform === 'win32' ? '.exe' : ''}`;
const FFMPEG_SHA256 = {
  'linux-arm64': '626f805548e49f0b266c5442d813fd504df50468be4ac99ad199e9e1bb21dd08',
  'linux-x64': 'ee482cdae52fca46fb42a38c5fd54b1cc506a2648251acbd062b6d175cffe12c',
  'macos-arm64': '9008e1776e4d377d59c039acae4d6bcf74d9992cfe1296caa5e4706557218ae8',
  'windows-x64': 'c9562c961a54ee42279c9e64b00f6c44544814c47e60ac0b2ce2633be1e2e807',
};
let ffmpegFetch = null;

function getFfmpeg() {
  if (hasFfmpeg()) return Promise.resolve(true);
  if (!PACKED) return Promise.resolve(false);
  return (ffmpegFetch ??= (async () => {
    try {
      const res = await fetch(FFMPEG_URL(), { signal: AbortSignal.timeout(10 * 60000) });
      if (!res.ok) return false;
      const data = Buffer.from(await res.arrayBuffer());
      // Only the exact program that was published is ever run.
      if (nodeCrypto.createHash('sha256').update(data).digest('hex') !== FFMPEG_SHA256[ownTarget()]) return false;
      fs.mkdirSync(path.dirname(FFMPEG), { recursive: true });
      const tmp = FFMPEG + '.part';
      fs.writeFileSync(tmp, data, { mode: 0o755 });
      fs.renameSync(tmp, FFMPEG);
      return hasFfmpeg();
    } catch {
      return false;
    } finally {
      ffmpegFetch = null;
    }
  })());
}

// ---------- Mac app bundle ----------

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.reach.client</string>
<key>CFBundleName</key><string>Reach</string>
<key>CFBundleExecutable</key><string>reach</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
<key>NSCameraUsageDescription</key><string>Reach shows this Mac's camera on your dashboard when you ask it to.</string>
<key>NSMicrophoneUsageDescription</key><string>Reach needs this to open the camera.</string>
</dict></plist>
`;

// Signs the app with a certificate made once on this Mac, so every later version counts as the same app to macOS
// and keeps the permissions it was given. If that does not work, an ad-hoc signature still lets it run
// (macOS then asks for the permissions again after an update).
function signApp() {
  const sec = (...a) => spawnSync('security', a, { stdio: 'ignore' });
  const keychain = path.join(HOME_DIR, 'reach-sign.keychain-db');
  const name = 'Reach Local Signing';
  try {
    if (!fs.existsSync(keychain)) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reach-sign-'));
      try {
        fs.writeFileSync(path.join(dir, 'c.cnf'), `[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=${name}\n[ext]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n`);
        const ssl = (...a) => spawnSync('openssl', a, { cwd: dir, stdio: 'ignore' });
        ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'k.pem', '-out', 'c.pem', '-days', '7300', '-config', 'c.cnf');
        ssl('pkcs12', '-export', '-inkey', 'k.pem', '-in', 'c.pem', '-out', 'id.p12', '-passout', 'pass:reach');
        sec('create-keychain', '-p', '', keychain);
        sec('set-keychain-settings', keychain);
        sec('unlock-keychain', '-p', '', keychain);
        sec('import', path.join(dir, 'id.p12'), '-k', keychain, '-P', 'reach', '-T', '/usr/bin/codesign');
        sec('set-key-partition-list', '-S', 'apple-tool:,apple:', '-s', '-k', '', keychain);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } else sec('unlock-keychain', '-p', '', keychain);
  } catch {}
  const sign = (id, extra = []) => spawnSync('codesign', ['--force', '--sign', id, ...extra, '--identifier', 'com.reach.client', APP], { stdio: 'ignore' }).status === 0;
  // codesign only finds the certificate in a keychain that is on the user's search list, so it is there while signing.
  const list = spawnSync('security', ['list-keychains', '-d', 'user'], { encoding: 'utf8' });
  const before = [...String(list.stdout).matchAll(/"(.+)"/g)].map((m) => m[1]);
  const added = list.status === 0 && !before.includes(keychain);
  if (added) sec('list-keychains', '-d', 'user', '-s', ...before, keychain);
  try {
    return sign(name) || sign('-');
  } finally {
    if (added) sec('list-keychains', '-d', 'user', '-s', ...before);
  }
}

// Puts the Info.plist in the app and signs it. Call after the program inside it was written or replaced.
function prepareApp() {
  if (!MAC) return;
  fs.writeFileSync(path.join(APP, 'Contents', 'Info.plist'), PLIST);
  signApp();
}

// Run once, from the background service, right after install: the questions macOS asks about the camera and the
// screen appear now, while someone is at the Mac, and each is answered once. Then the service restarts so that
// the screen permission takes effect.
async function askMacPermissions(cfg) {
  cfg.macPerms = 'done';
  saveConfig(cfg);
  if (!(await getFfmpeg())) return;
  const once = (src) =>
    new Promise((resolve) => {
      const c = spawn(ffmpegBin(), ffmpegArgs(src, 1), { stdio: 'ignore' });
      const t = setTimeout(() => c.kill(), 120000);
      c.on('close', () => (clearTimeout(t), resolve()));
      c.on('error', resolve);
    });
  await once('camera');
  await once('screen');
  spawn('launchctl', ['kickstart', '-k', `gui/${os.userInfo().uid}/${AGENT_LABEL}`], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// The ffmpeg command line that grabs the screen or the first camera of this machine as a stream of JPEGs.
function ffmpegArgs(src, frames = 0) {
  const p = process.platform;
  let input;
  if (src === 'screen') {
    input = { linux: ['-f', 'x11grab', '-framerate', '5', '-i', process.env.DISPLAY || ':0'], win32: ['-f', 'gdigrab', '-framerate', '5', '-i', 'desktop'], darwin: ['-f', 'avfoundation', '-framerate', '5', '-capture_cursor', '1', '-i', 'Capture screen 0'] }[p];
  } else if (p === 'win32') {
    const list = spawnSync(ffmpegBin(), ['-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { encoding: 'utf8', windowsHide: true });
    const cam = /"([^"]+)" \(video\)/.exec((list.stderr || '') + (list.stdout || ''));
    if (!cam) throw new Error('No camera found on this machine.');
    input = ['-f', 'dshow', '-i', 'video=' + cam[1]];
  } else {
    input = { linux: ['-f', 'v4l2', '-i', '/dev/video0'], darwin: ['-f', 'avfoundation', '-framerate', '30', '-i', '0'] }[p];
  }
  if (!input) throw new Error('Watching the ' + src + ' is not supported on ' + p + '.');
  return ['-loglevel', 'error', ...input, '-an', '-vf', "fps=5,scale='min(960,iw)':-2", '-pix_fmt', 'yuvj420p', '-c:v', 'mjpeg', '-q:v', '8', ...(frames ? ['-frames:v', String(frames)] : []), '-f', 'image2pipe', 'pipe:1'];
}

async function startClient(cfg) {
  const pubRaw = b64u.dec(publicOf(cfg.asecret));
  const aid = await agentIdOf(pubRaw);
  // Only the holder of the dashboard secret can derive this key, so only the dashboard can send us requests.
  const key = await channelKey(cfg.asecret, b64u.dec(checkPublic(cfg.dpub)));
  const base = await fleetBase(cfg.dpub);
  const T = { hello: `${base}/hello/${aid}`, to: `${base}/${aid}/to`, out: `${base}/${aid}/out`, who: `${base}/who`, re: (f) => `${base}/${aid}/re/${f}` };
  const boot = randId(6);
  const sessions = new Map();
  const reads = new Map();
  const writes = new Map();
  const jobs = new Map();
  const timers = [];
  let jobSeq = 0;

  const info = () => ({
    id: aid,
    name: cfg.name,
    host: os.hostname(),
    os: osLabel(),
    arch: process.arch,
    user: userName(),
    home: os.homedir(),
    roots: roots(),
    sep: path.sep,
    cpus: os.cpus().length,
    mem: os.totalmem(),
    version: PKG.version,
    ...(process.platform === 'darwin' ? { fda: fullDiskAccess() } : {}),
  });

  // Presence carries our public key in the clear so the dashboard can derive the shared key.
  // c: which of the link's two connections this is said on, so that a goodbye from the other one is not believed.
  const hello = async (y, c = link.index) => {
    const sealed = await seal(key, T.hello, { y, c, name: cfg.name, os: osLabel(), host: os.hostname(), boot, ts: Date.now() });
    const out = new Uint8Array(65 + sealed.length);
    out.set(pubRaw);
    out.set(sealed, 65);
    return out;
  };
  let lastAnnounce = 0;
  let later = null;
  const announce = (force) => {
    // Asked again right after announcing: answer a moment later rather than not at all, since the dashboard
    // that asks now was not listening yet.
    const wait = lastAnnounce + 1000 - Date.now();
    if (!force && wait > 0) {
      later ??= setTimeout(() => ((later = null), announce(true)), wait).unref();
      return;
    }
    lastAnnounce = Date.now();
    link.publish(T.hello, () => hello('pres'), 0).catch(() => {});
  };

  const link = Link.open({
    mqttConnect: mqtt.connect,
    broker: cfg.broker,
    subscribe: [T.who, T.to],
    wills: await Promise.all([0, 1].map(async (c) => ({ topic: T.hello, payload: Buffer.from(await hello('bye', c)) }))),
    onStatus: (s) => {
      console.log(new Date().toLocaleTimeString() + (s === 'online' ? '  connected' : '  disconnected, retrying...'));
      if (s === 'online') announce(true);
    },
    route: async (topic, payload) => {
      if (topic === T.who) return announce(false);
      const m = await unseal(key, topic, payload);
      if (m) handle(m.h, m.body);
    },
  });
  timers.push(setInterval(() => announce(true), 20000));
  // A laptop that slept holds a connection that looks fine but is dead (node's own timers were frozen too,
  // so mqtt's keepalive did not notice). A clock that jumped much further than this ran means we just woke up:
  // check the connection right away instead of waiting for mqtt's own keepalive to eventually catch it.
  let lastTick = Date.now();
  timers.push(
    setInterval(() => {
      const now = Date.now();
      if (now - lastTick > 20000) link.check(T.who);
      lastTick = now;
    }, 5000)
  );

  const resolveP = (p) => {
    if (!p) return os.homedir();
    if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
    return path.resolve(p);
  };

  const ops = {
    info: () => info(),

    async ls({ path: p }) {
      const dir = resolveP(p);
      const names = await fsp.readdir(dir, { withFileTypes: true });
      const truncated = names.length > 5000;
      const entries = await Promise.all(
        names.slice(0, 5000).map(async (d) => {
          const e = { n: d.name, d: d.isDirectory(), s: 0, m: 0 };
          try {
            const st = await fsp.stat(path.join(dir, d.name));
            e.d = st.isDirectory();
            e.s = st.size;
            e.m = st.mtimeMs;
          } catch {}
          return e;
        })
      );
      const parent = path.dirname(dir);
      return { path: dir, parent: parent === dir ? null : parent, sep: path.sep, entries, truncated };
    },

    async resolve({ cwd, path: p }) {
      const target = !p || p.startsWith('~') ? resolveP(p) : path.resolve(resolveP(cwd), p);
      if (!(await fsp.stat(target)).isDirectory()) throw new Error('Not a folder: ' + target);
      return { path: target };
    },

    async mkdir({ path: p }) {
      await fsp.mkdir(resolveP(p));
    },

    async rm({ path: p }) {
      const target = resolveP(p);
      if (path.dirname(target) === target || target === os.homedir()) throw new Error('Refusing to delete ' + target);
      await fsp.rm(target, { recursive: true });
    },

    async mv({ from, to }) {
      const a = resolveP(from);
      const b = resolveP(to);
      if (fs.existsSync(b)) throw new Error('Already exists: ' + b);
      try {
        await fsp.rename(a, b);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fsp.cp(a, b, { recursive: true, errorOnExist: true });
        await fsp.rm(a, { recursive: true });
      }
    },

    // Streams the file as 'ev' messages; the reader acks so we never run far ahead of it.
    async read({ path: p }, _body, ctx) {
      const file = resolveP(p);
      const fh = await fsp.open(file, 'r');
      const st = await fh.stat();
      if (!st.isFile()) {
        await fh.close();
        throw new Error('Not a file: ' + file);
      }
      const x = { acked: -1, cancelled: false, wake: null, touched: Date.now() };
      reads.set(ctx.id, x);
      (async () => {
        try {
          const buf = Buffer.alloc(CHUNK);
          for (let seq = 0, off = 0; ; seq++) {
            while (seq - x.acked > READ_WINDOW && !x.cancelled) {
              if (Date.now() - x.touched > 60000) x.cancelled = true;
              else await new Promise((r) => ((x.wake = r), setTimeout(r, 1000)));
            }
            if (x.cancelled) break;
            const { bytesRead } = await fh.read(buf, 0, CHUNK, off);
            off += bytesRead;
            const last = bytesRead < CHUNK || off >= st.size;
            await ctx.ev({ seq, last }, buf.subarray(0, bytesRead));
            if (last) break;
          }
        } catch {
          // The reader notices the stall and reports it.
        } finally {
          reads.delete(ctx.id);
          await fh.close().catch(() => {});
        }
      })();
      return { size: st.size, mtime: st.mtimeMs };
    },

    ack({ x, seq }) {
      const r = reads.get(x);
      if (!r) return;
      r.acked = Math.max(r.acked, seq);
      r.touched = Date.now();
      r.wake?.();
    },

    cancel({ x }) {
      const r = reads.get(x);
      if (r) r.cancelled = true;
      r?.wake?.();
      r?.kill?.();
    },

    // Live screen or camera: ffmpeg writes MJPEG, each frame goes to the dashboard as an 'ev'. Frames are dropped
    // (never queued) when the relay is behind. The dashboard's 'ack' every few seconds keeps it alive.
    // ponytail: needs ffmpeg installed; ~5 fps JPEG over the relay, WebRTC if real video is ever needed.
    async watch({ src }, _body, ctx) {
      if (src !== 'screen' && src !== 'camera') throw new Error('Unknown source: ' + src);
      if (!(await getFfmpeg())) throw new Error('ffmpeg is not installed on this machine.');
      const child = spawn(ffmpegBin(), ffmpegArgs(src), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const x = { touched: Date.now(), kill: () => child.kill('SIGKILL') };
      reads.set(ctx.id, x);
      const dog = setInterval(() => Date.now() - x.touched > 20000 && x.kill(), 5000);
      console.log(new Date().toLocaleTimeString() + `  ${src} is being watched from the dashboard`);
      let buf = Buffer.alloc(0);
      let seq = 0;
      let err = '';
      let started = false;
      return new Promise((resolve, reject) => {
        const end = (why) => {
          if (!reads.delete(ctx.id)) return;
          clearInterval(dog);
          x.kill();
          if (started) ctx.ev({ end: why }).catch(() => {});
          else reject(new Error(why));
        };
        child.stderr.on('data', (d) => (err = (err + d).slice(-400)));
        child.on('error', (e) => end(e.code === 'ENOENT' ? 'ffmpeg is not installed on this machine.' : e.message));
        child.on('close', () => end('The ' + src + ' stopped: ' + (err.trim().split('\n').pop() || 'ffmpeg exited') + (MAC ? ' On this Mac, allow Reach under System Settings > Privacy & Security > ' + (src === 'camera' ? 'Camera' : 'Screen Recording') + '.' : '')));
        child.stdout.on('data', (d) => {
          buf = Buffer.concat([buf, d]);
          // FF D9 only occurs as the end of a JPEG: inside the data a 0xFF byte is always followed by 00.
          for (let i; (i = buf.indexOf(JPEG_END)) >= 0; ) {
            const frame = buf.subarray(0, i + 2);
            buf = buf.subarray(i + 2);
            if (!started) {
              started = true;
              resolve({ src });
            }
            if (link.unacked <= 2) ctx.ev({ seq: seq++ }, frame).catch(() => {});
          }
        });
      });
    },

    async wopen({ path: p }) {
      const file = resolveP(p);
      const x = randId(8);
      const tmp = file + '.reach-' + x + '.part';
      const fh = await fsp.open(tmp, 'wx');
      writes.set(x, { file, tmp, fh, seq: 0, chain: Promise.resolve(), touched: Date.now() });
      return { x };
    },

    wchunk({ x, seq }, body) {
      const w = writes.get(x);
      if (!w) throw new Error('Upload not found.');
      if (seq !== w.seq) throw new Error('Upload out of order.');
      w.seq++;
      w.touched = Date.now();
      const data = Buffer.from(body);
      w.chain = w.chain.then(() => w.fh.writeFile(data));
      return w.chain;
    },

    async wclose({ x }) {
      const w = writes.get(x);
      if (!w) throw new Error('Upload not found.');
      writes.delete(x);
      try {
        await w.chain;
        await w.fh.close();
        await fsp.rename(w.tmp, w.file);
      } catch (e) {
        await w.fh.close().catch(() => {});
        await fsp.rm(w.tmp, { force: true });
        throw e;
      }
    },

    wabort: ({ x }) => abortWrite(x),

    async exec({ cmd, cwd }) {
      if (typeof cmd !== 'string' || !cmd.trim()) throw new Error('Empty command.');
      const dir = resolveP(cwd);
      if (!(await fsp.stat(dir)).isDirectory()) throw new Error('Not a folder: ' + dir);
      const j = startJob(cmd, dir);
      return { job: j.id, pty: j.pty };
    },

    jobs: () => [...jobs.values()].map((j) => ({ job: j.id, cmd: j.cmd, cwd: j.cwd, started: j.started, running: j.running, code: j.code, pty: j.pty })),

    tail({ job, max = CHUNK * 4 }) {
      const j = jobs.get(job);
      if (!j) throw new Error('That job is gone.');
      const end = Math.max(j.cursor, j.start);
      const from = Math.max(j.start, end - Math.min(max, CHUNK * 4));
      return new Reply({ from, end, running: j.running || !j.exitSent, code: j.code }, j.buf.subarray(from - j.start, end - j.start));
    },

    stdin({ job, eof }, body) {
      const j = jobs.get(job);
      if (!j?.running) throw new Error('That job is not running.');
      if (body?.length) j.child.stdin.write(Buffer.from(body));
      if (eof) j.child.stdin.end();
    },

    kill({ job }) {
      const j = jobs.get(job);
      if (j?.running) killJob(j);
    },

    // Asked by the dashboard when it sees that this machine is behind the newest release.
    update() {
      if (!selfUpdate) throw new Error('This machine was not installed as a background client, so it cannot update itself.');
      // Otherwise the dashboard would be told an update started that the choice saved here never lets happen.
      if (loadConfig().autoupdate === false) throw new Error('Updates are turned off on this machine ("reach autoupdate on" turns them on).');
      if (MAC && fullDiskAccess()) throw new Error('This Mac has Full Disk Access, which an update could take away, so it does not update itself. Run the install line on it again.');
      selfUpdate();
      return { started: true };
    },

    'scripts.get': () => cfg.scripts || [],

    'scripts.set'({ scripts }) {
      if (!Array.isArray(scripts)) throw new Error('Bad scripts list.');
      cfg.scripts = scripts.slice(0, 200).map((s) => ({ name: String(s.name || '').slice(0, 80), cmd: String(s.cmd || ''), cwd: String(s.cwd || '') }));
      saveConfig(cfg);
    },
  };

  async function abortWrite(x) {
    const w = writes.get(x);
    if (!w) return;
    writes.delete(x);
    await w.chain.catch(() => {});
    await w.fh.close().catch(() => {});
    await fsp.rm(w.tmp, { force: true });
  }

  function startJob(cmd, cwd) {
    const win = process.platform === 'win32';
    let run = cmd;
    let pty = false;
    let child;
    if (win) {
      // A Linux shell started without a terminal shows no prompt and looks dead, so open it inside a
      // terminal that Linux itself provides.
      const wsl = BARE_WSL.exec(cmd);
      if (wsl) {
        // "~" (start in the home folder) only counts when it comes first.
        const home = /(^|\s)~(\s|$)/.test(wsl[1]) ? ' ~' : '';
        const rest = wsl[1].replace(/(^|\s)~(?=\s|$)/g, '');
        run = `wsl${home}${rest} -e sh -c "export TERM=dumb PAGER=cat GIT_PAGER=cat SYSTEMD_PAGER=; command -v script >/dev/null && exec script -qfc '${PTY_SIZE}; exec \${SHELL:-sh}' /dev/null; exec sh -i"`;
        pty = true;
      }
      // Switch the console to UTF-8 first, then hand the command to a second cmd.exe through a
      // delayed-expansion variable so the outer shell never re-parses the user's quotes or operators.
      child = spawn('cmd.exe', ['/v:on', '/d', '/s', '/c', '"chcp 65001>nul & cmd.exe /d /s /c "!REACH_CMD!""'], { cwd, windowsVerbatimArguments: true, windowsHide: true, env: { ...process.env, WSL_UTF8: '1', REACH_CMD: run } });
    } else if (MAC) {
      pty = true;
      child = spawn('/bin/sh', ['-c', MAC_PTY, process.env.SHELL || '/bin/sh', PTY_SIZE + '\n' + cmd], { cwd, detached: true, env: { ...process.env, ...PTY_ENV } });
    } else if (hasPty()) {
      pty = true;
      child = spawn('script', ['-qfec', PTY_SIZE + '\n' + cmd, '/dev/null'], { cwd, detached: true, env: { ...process.env, ...PTY_ENV } });
    } else {
      child = spawn(process.env.SHELL || 'sh', ['-c', cmd], { cwd, detached: true });
    }
    const j = { id: 'j' + ++jobSeq + boot, cmd, cwd, started: Date.now(), child, buf: Buffer.alloc(0), start: 0, cursor: 0, running: true, code: null, exitSent: false, pty };
    jobs.set(j.id, j);
    const add = (d) => {
      j.buf = Buffer.concat([j.buf, d]);
      if (j.buf.length > RING) {
        const cut = j.buf.length - RING;
        j.buf = j.buf.subarray(cut);
        j.start += cut;
      }
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.stdin.on('error', () => {});
    child.on('error', (e) => {
      add(Buffer.from('reach: could not start: ' + e.message + '\n'));
      finish(-1);
    });
    child.on('close', (code, signal) => finish(code ?? (signal ? 128 : -1)));
    const finish = (code) => {
      if (!j.running) return;
      j.running = false;
      // The terminal wrapper reports success when it is stopped; a stopped job did not succeed.
      j.code = j.killed && code === 0 ? 143 : code;
      const done = [...jobs.values()].filter((o) => !o.running);
      for (const old of done.slice(0, Math.max(0, jobs.size - MAX_JOBS))) jobs.delete(old.id);
    };
    return j;
  }

  function killJob(j) {
    j.killed = true;
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(j.child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
      return;
    }
    const signal = (s) => {
      try {
        process.kill(-j.child.pid, s);
      } catch {}
    };
    signal('SIGTERM');
    setTimeout(() => j.running && signal('SIGKILL'), 3000).unref();
  }

  // Publishes job output at a bounded rate; anything it skips stays readable through 'tail'.
  timers.push(
    setInterval(() => {
      if (!link.connected) return;
      for (const j of jobs.values()) {
        if (link.unacked > 8) return;
        const end = j.start + j.buf.length;
        if (j.cursor < j.start) j.cursor = j.start;
        if (j.cursor < end) {
          const chunk = j.buf.subarray(j.cursor - j.start, Math.min(end, j.cursor + CHUNK) - j.start);
          link.send(key, T.out, { y: 'out', job: j.id, off: j.cursor }, chunk).catch(() => {});
          j.cursor += chunk.length;
        }
        if (j.cursor >= end && !j.running && !j.exitSent) {
          j.exitSent = true;
          link.send(key, T.out, { y: 'exit', job: j.id, code: j.code, end }).catch(() => {});
        }
      }
    }, 40)
  );

  // Drop uploads whose sender disappeared.
  timers.push(
    setInterval(() => {
      for (const [x, w] of writes) if (Date.now() - w.touched > 120000) abortWrite(x);
    }, 30000)
  );

  function handle(h, body) {
    if (typeof h.f !== 'string' || !/^c[0-9a-f]{16}$/.test(h.f)) return;
    const to = T.re(h.f);
    if (h.y === 'hello') {
      const s = randId(12);
      sessions.set(s, { f: h.f, n: 0 });
      if (sessions.size > 500) sessions.delete(sessions.keys().next().value);
      link.send(key, to, { y: 'welcome', c: h.c, s, info: info() }).catch(() => {});
      return;
    }
    if (h.y !== 'req') return;
    const sess = sessions.get(h.s);
    if (!sess || sess.f !== h.f) {
      link.send(key, to, { y: 'nosession', id: h.id }).catch(() => {});
      return;
    }
    // Each request carries a strictly increasing counter, so a recorded request cannot be replayed.
    if (!Number.isInteger(h.n) || h.n <= sess.n) return;
    sess.n = h.n;
    const ctx = { id: h.id, ev: (extra, b) => link.send(key, to, { y: 'ev', id: h.id, ...extra }, b) };
    let result;
    try {
      if (!Object.hasOwn(ops, h.op)) throw new Error('Unknown operation: ' + h.op);
      result = Promise.resolve(ops[h.op](h.a || {}, body, ctx));
    } catch (e) {
      result = Promise.reject(e);
    }
    result
      .then((r) => (r instanceof Reply ? link.send(key, to, { y: 'res', id: h.id, ok: true, r: r.r }, r.body) : link.send(key, to, { y: 'res', id: h.id, ok: true, r: r ?? null })))
      .catch((e) => link.send(key, to, { y: 'res', id: h.id, ok: false, e: String(e?.message || e) }))
      .catch(() => {});
  }

  return {
    dpub: cfg.dpub,
    busy: () => reads.size > 0 || writes.size > 0 || [...jobs.values()].some((j) => j.running),
    async stop() {
      for (const t of timers) clearInterval(t);
      for (const j of jobs.values()) if (j.running) killJob(j);
      for (const r of reads.values()) r.kill?.();
      await Promise.race([link.publish(T.hello, () => hello('bye'), 0).catch(() => {}), new Promise((r) => setTimeout(r, 300))]);
      link.close();
    },
  };
}

// ---------- client programs: this executable with a dashboard's public address stamped onto its end ----------

const STAMP = /\n#REACH-CLIENT(#p=[A-Za-z0-9_-]{87}(?:&b=[A-Za-z0-9_%.~+-]+)?)#END#\n$/;

function findStamp(data) {
  const m = STAMP.exec(data.subarray(Math.max(0, data.length - 1024)).toString('latin1'));
  if (!m) return null;
  const p = new URLSearchParams(m[1].slice(1));
  return { pub: checkPublic(p.get('p')), broker: checkBroker(p.get('b') || ''), length: Buffer.byteLength(m[0], 'latin1') };
}

function ownStamp() {
  if (!PACKED) return null;
  const fd = fs.openSync(process.execPath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, 1024));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return findStamp(buf);
  } finally {
    fs.closeSync(fd);
  }
}

// The stamp holds nothing secret: it only says which dashboard the machine should appear on.
function stampClient(program, pub, broker) {
  const old = findStamp(program);
  if (old) program = program.subarray(0, program.length - old.length);
  const link = '#' + new URLSearchParams({ p: checkPublic(pub), ...(broker ? { b: checkBroker(broker) } : {}) });
  const stamp = Buffer.from(`\n#REACH-CLIENT${link}#END#\n`, 'latin1');
  if (!STAMP.test(stamp.toString('latin1'))) throw new Error('That relay address cannot be stamped.');
  return windowless(Buffer.concat([program, stamp]));
}

// Marks a Windows program as a window-less (GUI subsystem) app so that starting it opens no console window.
// Other programs are returned unchanged.
function windowless(program) {
  if (program.length < 0x40 || program.readUInt16LE(0) !== 0x5a4d) return program;
  const pe = program.readUInt32LE(0x3c);
  if (pe + 94 > program.length || program.readUInt32LE(pe) !== 0x4550) return program;
  const out = Buffer.from(program);
  out.writeUInt16LE(2, pe + 24 + 68);
  return out;
}

const programCache = new Map();
// fresh: always the newest release, even for this computer's own system.
async function programFor(target, fresh = false) {
  if (!TARGETS.includes(target)) throw new Error('Unknown system: ' + target);
  if (!fresh && PACKED && target === ownTarget()) return fs.readFileSync(process.execPath);
  if (fresh || !programCache.has(target)) {
    const url = `${RELEASES}reach-dashboard-${target}${target.startsWith('windows') ? '.exe' : ''}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not download ${url} (${res.status}).`);
    programCache.set(target, Buffer.from(await res.arrayBuffer()));
  }
  return programCache.get(target);
}

// ---------- dashboard program: serves the dashboard page to this computer only ----------

function serveDashboard(cfg, port, state) {
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
  const docs = path.join(ROOT, 'docs');
  const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  const readBody = (req) =>
    new Promise((resolve, reject) => {
      let data = '';
      req.on('data', (d) => ((data += d), data.length > 4096 && reject(new Error('too large'))));
      req.on('end', () => {
        try {
          resolve(JSON.parse(data || '{}'));
        } catch (e) {
          reject(e);
        }
      });
    });

  const api = async (req, res, url) => {
    const name = url.pathname.slice(5);
    if (name === 'ping') return json(res, 200, { reach: PKG.version, clientOnly: !!state.clientOnly, fda: fullDiskAccess() });
    if (state.clientOnly && name !== 'quit') return json(res, 404, { error: 'not found' });
    if (name === 'client' && req.method === 'GET') {
      // The page starts this as a normal download. It returns a program that holds no secret.
      const target = url.searchParams.get('target');
      const data = stampClient(await programFor(target), url.searchParams.get('p'), url.searchParams.get('b') || '');
      const file = `reach-client-${target}${target.startsWith('windows') ? '.exe' : ''}`;
      return res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': data.length, 'content-disposition': `attachment; filename="${file}"`, 'cache-control': 'no-store' }).end(data);
    }
    // Everything else changes this machine, so it must come from our own page (a custom header cannot be sent cross-site).
    if (req.headers['x-reach'] !== '1') return json(res, 403, { error: 'forbidden' });
    if (name === 'status' && req.method === 'GET') {
      return json(res, 200, { name: cfg.name, os: osLabel(), version: PKG.version, target: ownTarget(), targets: TARGETS, enrolled: state.client?.dpub || (state.serviceRunning && cfg.dpub) || '', pairCode: state.pairCode || '', pending: !!cfg.pending, broker: cfg.broker || '' });
    }
    // A dashboard prepared by "reach kit" waits here until the page has locked it with the user's password.
    // The key is handed only to the page this program opened itself, which carries a one-time token.
    if (name === 'claim' && req.method === 'POST') {
      if (!cfg.pending) return json(res, 404, { error: 'No prepared dashboard is waiting.' });
      const token = String((await readBody(req)).token || '');
      if (token.length !== state.claimToken.length || !nodeCrypto.timingSafeEqual(Buffer.from(token), Buffer.from(state.claimToken))) return json(res, 403, { error: 'Open the dashboard from the reach program to finish setting it up.' });
      return json(res, 200, { secret: cfg.pending, broker: cfg.broker || '' });
    }
    if (name === 'quit' && req.method === 'POST') {
      json(res, 200, { ok: true });
      return void setTimeout(state.quit, 100);
    }
    if (name === 'open' && req.method === 'POST') {
      state.openDashboard();
      return json(res, 200, { ok: true });
    }
    if (name === 'claimed' && req.method === 'POST') {
      delete cfg.pending;
      saveConfig(cfg);
      return json(res, 200, { ok: true });
    }
    if (name === 'enroll' && req.method === 'POST') {
      const body = await readBody(req);
      await state.enroll(checkPublic(body.p), checkBroker(body.b || ''));
      return json(res, 200, { ok: true });
    }
    if (name === 'pair' && req.method === 'POST') return json(res, 200, { code: state.startPairing() });
    return json(res, 404, { error: 'not found' });
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    // Refuse other sites reaching this server through the browser (cross-site requests, DNS rebinding).
    const site = req.headers['sec-fetch-site'];
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host) || (site && site !== 'same-origin' && !(site === 'none' && !url.pathname.startsWith('/api/')))) {
      return res.writeHead(403).end();
    }
    if (url.pathname.startsWith('/api/')) return api(req, res, url).catch((e) => json(res, 400, { error: String(e.message || e) }));
    if (state.clientOnly) return res.writeHead(404).end();
    const name = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const send = (data) => res.writeHead(200, { 'content-type': types[path.extname(name)], 'cache-control': 'no-store' }).end(data);
    if (PACKED) return Object.hasOwn(PACKED, name) ? send(PACKED[name]) : res.writeHead(404).end();
    const file = path.join(docs, name);
    if (!file.startsWith(docs + path.sep) || !types[path.extname(file)]) return res.writeHead(404).end();
    fs.readFile(file, (e, data) => (e ? res.writeHead(404).end() : send(data)));
  });
  return new Promise((resolve, reject) => {
    server.once('error', (e) => reject(e.code === 'EADDRINUSE' ? new Error(`Port ${port} is busy. reach is probably already running in the background ("reach stop" stops it).`) : e));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'win32' ? ['cmd.exe', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).on('error', () => {}).unref();
  } catch {}
}

// ---------- kit: a prepared dashboard plus client programs for it ----------

async function makeKit(cfg, folder, targets) {
  for (const t of targets) if (!TARGETS.includes(t)) throw new Error(`Unknown system "${t}". Choose from: ${TARGETS.join(', ')}`);
  const fileFor = (t) => path.join(folder, `reach-client-${t}${t.startsWith('windows') ? '.exe' : ''}`);
  // A key that is still waiting is used again, so then nothing is lost.
  if (!cfg.pending && (cfg.dpub || targets.some((t) => fs.existsSync(fileFor(t))))) {
    console.log(`This makes a NEW, empty dashboard. Every machine you already added stays on the old one, and the client programs in
${folder} are replaced by ones for the new dashboard.
To make client programs for the dashboard you have, use "reach clients" instead.\n`);
    const p = prompter();
    const answer = await p.ask('Make a new dashboard anyway? (yes/no) ', true).catch(() => '').finally(p.close);
    if (!/^(yes|sim)$/i.test(answer)) throw new Error('Nothing was changed.');
  }
  // The new dashboard key waits in this computer's private config until the dashboard page locks it with a password.
  if (!cfg.pending) cfg.pending = await newSecret();
  const pub = publicOf(cfg.pending);
  cfg.dpub = pub;
  saveConfig(cfg);
  fs.mkdirSync(folder, { recursive: true });
  console.log('Dashboard prepared for this computer.\n');
  for (const t of targets) {
    const file = fileFor(t);
    process.stdout.write(`Making ${file} ... `);
    fs.writeFileSync(file, stampClient(await programFor(t), pub, cfg.broker), { mode: 0o755 });
    console.log('done');
  }
  cfg.kit = { folder, targets, version: PKG.version };
  saveConfig(cfg);
  console.log('\nNext:\n  1. Start the dashboard program on this computer and choose your password. This computer is added by itself.');
  console.log('  2. Run a client program on any other computer. It appears on your dashboard by itself.');
}

// Client programs for the dashboard this computer is already on. Unlike a kit this makes no new dashboard,
// so machines that are on the dashboard stay there.
async function makeClients(cfg, folder, targets, fresh = false, version = PKG.version) {
  for (const t of targets) if (!TARGETS.includes(t)) throw new Error(`Unknown system "${t}". Choose from: ${TARGETS.join(', ')}`);
  if (!cfg.dpub) throw new Error('This computer is not on a dashboard yet, so there is no dashboard to make client programs for.');
  fs.mkdirSync(folder, { recursive: true });
  for (const t of targets) {
    const file = path.join(folder, `reach-client-${t}${t.startsWith('windows') ? '.exe' : ''}`);
    const program = await programFor(t, fresh);
    // A program for another system cannot be tried out here, so at least it must be the release it should be.
    if (fresh && !program.includes(`"version":"${version}"`)) throw new Error(`The download for ${t} is not version ${version}.`);
    fs.writeFileSync(file + '.part', stampClient(program, cfg.dpub, cfg.broker), { mode: 0o755 });
    fs.renameSync(file + '.part', file);
    console.log('Made ' + file);
  }
  cfg.kit = { folder, targets, version };
  saveConfig(cfg);
}

// When the dashboard program starts: brings the client programs it made earlier to the newest release.
async function refreshKit(cfg) {
  if (!cfg.kit?.folder || !cfg.dpub || !fs.existsSync(cfg.kit.folder)) return;
  const latest = await latestVersion();
  if (!latest || !newer(latest, cfg.kit.version)) return;
  await makeClients(cfg, cfg.kit.folder, cfg.kit.targets, true, latest);
  console.log(`The client programs in ${cfg.kit.folder} are now version ${latest}. They still belong to your dashboard.`);
}

// ---------- background service: install, autostart, tray icon ----------

const local = (port, name, method = 'GET') =>
  fetch(`http://127.0.0.1:${port}/api/${name}`, { method, headers: { 'x-reach': '1', 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined, signal: AbortSignal.timeout(2000) })
    .then((r) => r.json())
    .catch(() => null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stopService(port) {
  if (!(await local(port, 'ping'))?.reach) return false;
  await local(port, 'quit', 'POST');
  for (let i = 0; i < 40 && (await local(port, 'ping'))?.reach; i++) await sleep(250);
  return true;
}

// Copies this program to its permanent place. The installed Windows copy is window-less.
function install() {
  if (path.resolve(process.execPath) === INSTALLED) return;
  fs.mkdirSync(path.dirname(INSTALLED), { recursive: true });
  const tmp = INSTALLED + '.new';
  fs.writeFileSync(tmp, windowless(fs.readFileSync(process.execPath)), { mode: 0o755 });
  fs.renameSync(tmp, INSTALLED);
  prepareApp();
}

const autostartFile = path.join(os.homedir(), '.config', 'autostart', RUN_NAME + '.desktop');
const launchAgent = path.join(os.homedir(), 'Library', 'LaunchAgents', AGENT_LABEL + '.plist');
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';

function setAutostart(on, port) {
  const args = '--background' + (port !== 7700 ? ' --port ' + port : '');
  if (process.platform === 'win32') {
    const r = on ? spawnSync('reg', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', `"${INSTALLED}" ${args}`, '/f'], { windowsHide: true }) : spawnSync('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], { windowsHide: true });
    return r.status === 0;
  }
  if (process.platform === 'darwin') {
    if (!on) return fs.rmSync(launchAgent, { force: true }), true;
    const xml = (v) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    fs.mkdirSync(path.dirname(launchAgent), { recursive: true });
    fs.writeFileSync(launchAgent, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>com.${xml(RUN_NAME)}.client</string>\n<key>ProgramArguments</key><array>${[INSTALLED, ...args.split(' ')].map((a) => `<string>${xml(a)}</string>`).join('')}</array>\n<key>RunAtLoad</key><true/>\n</dict></plist>\n`);
    return true;
  }
  if (process.platform !== 'linux') return false;
  if (!on) return fs.rmSync(autostartFile, { force: true }), true;
  fs.mkdirSync(path.dirname(autostartFile), { recursive: true });
  fs.writeFileSync(autostartFile, `[Desktop Entry]\nType=Application\nName=reach\nExec="${INSTALLED}" ${args}\nX-GNOME-Autostart-enabled=true\n`);
  return true;
}

// Starts the installed client through the Mac's own startup service. Returns false if that did not work.
function startLaunchAgent() {
  try {
    const domain = 'gui/' + os.userInfo().uid;
    spawnSync('launchctl', ['bootout', domain, launchAgent], { stdio: 'ignore' });
    return spawnSync('launchctl', ['bootstrap', domain, launchAgent], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

// Shown once, while someone is still sitting at the Mac: the one permission that stops macOS from asking
// on this Mac's screen each time the dashboard opens a protected folder.
function macAccessHelp() {
  console.log(`\nOne more step, so that this Mac never asks for permission on its screen while you are away:
  1. System Settings is opening at Privacy & Security > Full Disk Access.
  2. Drag "Reach" from the Finder window that is opening into that list, and switch it on.
     (Or press + there, then Cmd+Shift+G, and type: ${APP})
  3. Come back here and press Enter. reach restarts so that it takes effect.
Without this, macOS shows a question on this Mac's screen the first time the dashboard opens
Desktop, Documents, Downloads or an external disk, and waits there for an answer.`);
  for (const args of [['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'], ['-R', APP]]) {
    try {
      spawn('open', args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    } catch {}
  }
}

// Closes the Mac's Terminal window this runs in, once nothing runs in it any more: by itself Terminal leaves it
// open with "[Process completed]". A window with more tabs, or one that is still in use, stays.
function closeWindow() {
  const tty = spawnSync('ps', ['-o', 'tty=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim();
  if (process.env.TERM_PROGRAM !== 'Apple_Terminal' || !/^ttys\d+$/.test(tty)) return;
  const script = `on run argv
tell application "Terminal"
repeat with w in windows
try
if (count of tabs of w) is 1 and tty of tab 1 of w is item 1 of argv then
close w
return
end if
end try
end repeat
end tell
end run`;
  const wait = 'for i in 1 2 3 4 5 6 7 8 9 10; do sleep 0.5; [ -z "$(ps -t "$1" -o pid=)" ] && exec osascript -e "$2" "/dev/$1"; done';
  spawn('/bin/sh', ['-c', wait, 'sh', tty, script], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

function hasAutostart() {
  if (process.platform === 'win32') return spawnSync('reg', ['query', RUN_KEY, '/v', RUN_NAME], { windowsHide: true }).status === 0;
  return fs.existsSync(process.platform === 'darwin' ? launchAgent : autostartFile);
}

// Windows notification-area icon, drawn and run by a hidden PowerShell helper. It prints the menu item that
// was clicked and reads one JSON line per update. When this program ends, its input closes and it exits.
const TRAY_SCRIPT = String.raw`
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$bmp = New-Object System.Drawing.Bitmap 32, 32
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = 'AntiAlias'
$g.Clear([System.Drawing.Color]::FromArgb(15, 18, 22))
$green = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(74, 222, 128)), 4
$white = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(230, 234, 239)), 4
$g.DrawLines($green, [System.Drawing.Point[]]@((New-Object System.Drawing.Point 7, 8), (New-Object System.Drawing.Point 16, 16), (New-Object System.Drawing.Point 7, 24)))
$g.DrawLine($white, 18, 24, 27, 24)
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
$n.Text = 'reach'
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add('Open dashboard')
$toggle = $menu.Items.Add('Disable')
$auto = $menu.Items.Add('Start with Windows')
[void]$menu.Items.Add('-')
$quit = $menu.Items.Add('Quit')
$open.add_Click({ [Console]::Out.WriteLine('open') })
$toggle.add_Click({ [Console]::Out.WriteLine('toggle') })
$auto.add_Click({ [Console]::Out.WriteLine('autostart') })
$quit.add_Click({ [Console]::Out.WriteLine('quit') })
$n.add_MouseClick({ if ($_.Button -eq 'Left' -and $open.Visible) { [Console]::Out.WriteLine('open') } })
$n.ContextMenuStrip = $menu
$n.Visible = $true
$script:task = [Console]::In.ReadLineAsync()
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 250
$timer.add_Tick({
  while ($script:task.IsCompleted) {
    $line = $script:task.Result
    if ($null -eq $line) { $n.Visible = $false; $n.Dispose(); [System.Windows.Forms.Application]::Exit(); return }
    try {
      $m = $line | ConvertFrom-Json
      if ($null -ne $m.text) { $n.Text = [string]$m.text }
      if ($null -ne $m.toggle) { $toggle.Text = [string]$m.toggle }
      if ($null -ne $m.canToggle) { $toggle.Enabled = [bool]$m.canToggle }
      if ($null -ne $m.auto) { $auto.Checked = [bool]$m.auto }
      if ($null -ne $m.open) { $open.Visible = [bool]$m.open }
      if ($null -ne $m.balloon) { $n.ShowBalloonTip(5000, 'reach', [string]$m.balloon, 'Info') }
    } catch {}
    $script:task = [Console]::In.ReadLineAsync()
  }
})
$timer.Start()
[Console]::Out.WriteLine('ready')
[System.Windows.Forms.Application]::Run()
`;

function startTray(onCommand) {
  if (process.platform !== 'win32' || process.env.REACH_NO_TRAY) return null;
  const child = spawn('powershell.exe', ['-NoProfile', '-NoLogo', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(TRAY_SCRIPT, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) onCommand(buf.slice(0, i).trim());
  });
  return { update: (m) => child.stdin.write(JSON.stringify(m) + '\n'), close: () => child.stdin.end() };
}

// ---------- updates: the installed background client replaces itself when a newer release is out ----------

const rejected = new Set();
// Set by the installed background client: looks for a newer release now.
let selfUpdate = null;

async function latestVersion() {
  const page = await fetch(REPO + '/latest', { redirect: 'manual', signal: AbortSignal.timeout(20000) });
  return /\/tag\/v(\d+\.\d+\.\d+)$/.exec(page.headers.get('location') || '')?.[1] || null;
}

// Puts a newer program in the installed place. Returns its version when the caller should restart into it.
// skip: a version that was installed before and did not come up.
async function fetchUpdate(stamp, skip) {
  // A changed program loses the Full Disk Access a Mac was given, and macOS would start asking on its screen again.
  if (process.platform === 'darwin' && fullDiskAccess()) return null;
  const latest = await latestVersion();
  if (!latest || latest === skip || rejected.has(latest) || !newer(latest, PKG.version)) return null;
  const win = process.platform === 'win32';
  const res = await fetch(`${RELEASES}reach-dashboard-${ownTarget()}${win ? '.exe' : ''}`, { signal: AbortSignal.timeout(15 * 60000) });
  // A release appears a few minutes before its programs are attached: try again at the next check.
  if (!res.ok) return null;
  const data = Buffer.from(await res.arrayBuffer());
  const fresh = path.join(path.dirname(INSTALLED), win ? 'reach-new.exe' : 'reach-new');
  fs.writeFileSync(fresh, stamp ? stampClient(data, stamp.pub, stamp.broker) : windowless(data), { mode: 0o755 });
  // Only switch to a download that really runs on this machine and is the version it claims to be.
  const check = spawnSync(fresh, ['--help'], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  if (check.status !== 0 || !String(check.stdout).startsWith(`reach ${latest} `)) {
    rejected.add(latest);
    fs.rmSync(fresh, { force: true });
    return null;
  }
  // A running program can be renamed but not overwritten.
  const old = SPARE + '.old';
  fs.rmSync(old, { force: true });
  fs.renameSync(INSTALLED, old);
  try {
    fs.renameSync(fresh, INSTALLED);
  } catch (e) {
    fs.renameSync(old, INSTALLED);
    throw e;
  }
  prepareApp();
  return latest;
}

// ---------- cli ----------

async function main() {
  // What follows these is for the other machine, so it is not read as options here.
  const [first, ...others] = process.argv.slice(2);
  if (REMOTE.includes(first)) {
    const code = await remote(first, others, path.join(HOME_DIR, 'dashboard.json'));
    return process.stdout.write('', () => process.exit(code));
  }
  const { flags, rest } = parseArgs(process.argv.slice(2));
  const cmd = rest[0] || 'up';
  if (flags.help || cmd === 'help') return console.log(HELP);
  if (!['up', 'pair', 'client', 'name', 'kit', 'clients', 'stop', 'autostart', 'autoupdate', 'join'].includes(cmd)) throw new Error(`Unknown command "${cmd}".\n\n${HELP}`);
  const cfg = loadConfig();
  if (flags.name) cfg.name = flags.name;
  if (flags.broker !== undefined) cfg.broker = checkBroker(flags.broker);
  if (cmd === 'name') {
    if (!rest[1]) throw new Error('Usage: reach name <name>');
    cfg.name = rest.slice(1).join(' ');
  }
  if (!cfg.name) cfg.name = os.hostname();
  if (!cfg.asecret) cfg.asecret = await newSecret();
  if (cfg.broker === DEFAULT_BROKER) cfg.broker = '';
  checkBroker(cfg.broker);
  const stamp = ownStamp();
  if (stamp) {
    cfg.dpub = stamp.pub;
    cfg.broker = stamp.broker;
  }
  if (cmd === 'join') {
    if (stamp) throw new Error('This client program already belongs to a dashboard. Just run it.');
    cfg.dpub = checkPublic(rest[1]);
    cfg.disabled = false;
    if (MAC && cfg.macPerms !== 'done') cfg.macPerms = 'ask';
  }
  if (cfg.dpub) checkPublic(cfg.dpub);
  saveConfig(cfg);
  // The dashboard page uses 7700. The background client answers "are you running?" and "stop" on 7701.
  const SERVICE_DEFAULT = Number(process.env.REACH_SERVICE_PORT) || 7701;
  const servicePort = stamp || cmd !== 'up' || flags.background ? Number(flags.port) || SERVICE_DEFAULT : SERVICE_DEFAULT;
  const port = Number(flags.port) || 7700;
  if (cmd === 'name') return console.log(`This machine is now called "${cfg.name}".`);
  if (cmd === 'kit') {
    if (stamp) throw new Error('This is a client program. Use the dashboard program to make a kit.');
    return makeKit(cfg, path.resolve(rest[1] || '.'), (flags.targets || 'windows-x64,linux-x64').split(','));
  }
  if (cmd === 'clients') {
    if (stamp) throw new Error('This is a client program. Use the dashboard program to make client programs.');
    return makeClients(cfg, path.resolve(rest[1] || cfg.kit?.folder || '.'), (flags.targets || cfg.kit?.targets?.join(',') || 'windows-x64,linux-x64').split(','));
  }
  if (cmd === 'stop') return console.log((await stopService(servicePort)) ? 'Stopped.' : 'The reach client is not running in the background.');
  if (cmd === 'autostart') {
    if (!['on', 'off'].includes(rest[1])) throw new Error('Usage: reach autostart on|off');
    cfg.autostart = rest[1] === 'on';
    saveConfig(cfg);
    if (cfg.autostart) {
      if (!cfg.dpub) throw new Error('This machine is not on a dashboard yet.');
      if (!PACKED) throw new Error('Starting with the computer needs the downloaded program, not the source.');
      install();
    }
    if (!setAutostart(cfg.autostart, servicePort)) throw new Error('Starting with the computer is not supported on this system.');
    return console.log(cfg.autostart ? 'reach now starts with the computer.' : 'reach no longer starts with the computer.');
  }

  if (cmd === 'autoupdate') {
    if (!['on', 'off'].includes(rest[1])) throw new Error('Usage: reach autoupdate on|off');
    cfg.autoupdate = rest[1] === 'on';
    saveConfig(cfg);
    return console.log(cfg.autoupdate ? 'The background client installs new versions by itself.' : 'The background client stays on this version until you install another.');
  }

  // A client program hands over to an installed copy of itself that runs in the background and at startup.
  if (((cmd === 'up' && stamp) || (cmd === 'join' && PACKED)) && !flags.foreground && !flags.background) {
    await stopService(servicePort);
    install();
    if (cfg.autostart !== false) setAutostart(true, servicePort);
    if (!hasFfmpeg()) console.log('Getting the helper that lets the dashboard show this computer\'s screen and camera...');
    await getFfmpeg();
    const ping = async (tries) => {
      for (let i = 0; i < tries && !(await local(servicePort, 'ping'))?.reach; i++) await sleep(250);
      return !!(await local(servicePort, 'ping'))?.reach;
    };
    const startService = async () => {
      // On a Mac the startup service starts it, so that macOS sees the same program now as after a restart
      // and a permission given to it once keeps counting.
      const viaService = process.platform === 'darwin' && cfg.autostart !== false && startLaunchAgent() && (await ping(20));
      if (!viaService) spawn(INSTALLED, ['--background', '--fresh', '--port', String(servicePort)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      await ping(60);
    };
    await startService();
    if (!(await local(servicePort, 'ping'))?.reach) throw new Error('reach did not start in the background. Try again with --foreground to see why.');
    console.log(`"${cfg.name}" is on your dashboard. reach keeps running in the background and starts with the computer.`);
    if (process.platform !== 'win32') console.log(`\nStop it with:           "${INSTALLED}" stop\nNo longer at startup:   "${INSTALLED}" autostart off`);
    if (MAC && cfg.macPerms === 'ask') console.log('\nmacOS will now ask twice on this Mac\'s screen, for the camera and then for screen recording.\nClick Allow both times. It only asks once.');
    // Asked of the background client: this program would only see what the Terminal it runs in is allowed.
    const access = async () => (await local(servicePort, 'ping'))?.fda;
    if (MAC && process.stdin.isTTY && process.stdout.isTTY && (await access()) === false) {
      macAccessHelp();
      await new Promise((r) => process.stdin.once('data', r).once('end', r));
      process.stdin.pause();
      await stopService(servicePort);
      await startService();
      console.log((await access()) ? 'Full Disk Access is on. All set.' : 'Full Disk Access is still off. reach works without it; run the same command again to retry.');
    }
    // The install line ends the shell only when this succeeds, so what still needs reading stays on the screen.
    if (MAC && flags.close) (await access()) ? closeWindow() : (process.exitCode = 1);
    return;
  }

  const background = !!flags.background;
  if (MAC && PACKED && background && cfg.dpub) {
    // A version from before the app bundle runs from ~/.reach/bin: move into the app.
    if (path.resolve(process.execPath) !== INSTALLED) {
      install();
      cfg.macPerms = 'ask';
      saveConfig(cfg);
      if (cfg.autostart !== false) setAutostart(true, servicePort);
      spawn(INSTALLED, ['--background', '--port', String(servicePort)], { detached: true, stdio: 'ignore' }).unref();
      process.exit(0);
    }
    // Versions up to 0.5.2 left the replaced program inside the app when they updated to this one.
    if (fs.existsSync(INSTALLED + '.old')) {
      fs.rmSync(INSTALLED + '.old', { force: true });
      prepareApp();
    }
    // Started some other way than by the startup service (an update does): hand over to it, so that macOS
    // sees the app started the way it will be after a restart.
    if (process.env.XPC_SERVICE_NAME !== AGENT_LABEL && cfg.autostart !== false && hasAutostart() && startLaunchAgent()) process.exit(0);
  }
  // If the background client already runs on this computer, the dashboard program must not start a second one.
  const serviceRunning = cmd === 'up' && !stamp && !background && !!(await local(SERVICE_DEFAULT, 'ping'))?.reach;
  const url = `http://127.0.0.1:${port}/`;
  let tray = null;
  const state = {
    client: null,
    pairCode: '',
    clientOnly: !!stamp || background,
    serviceRunning,
    claimToken: randId(16),
    openDashboard() {
      const link = url + (cfg.pending ? '#claim=' + state.claimToken : '');
      flags.noOpen ? console.log('Open: ' + link) : openBrowser(link);
    },
    async quit() {
      tray?.close();
      await state.client?.stop();
      process.exit(0);
    },
    async enroll(pub, broker) {
      if (state.client?.dpub === pub && (cfg.broker || '') === broker) return;
      await state.client?.stop();
      cfg.dpub = pub;
      cfg.broker = broker;
      cfg.disabled = false;
      saveConfig(cfg);
      state.client = await startClient(cfg);
      console.log(`"${cfg.name}" is now on the dashboard.`);
      refreshTray(`"${cfg.name}" is now on your dashboard.`);
    },
    startPairing() {
      if (state.pairCode) return state.pairCode;
      const code = (state.pairCode = newPairCode());
      pairWait({ mqttConnect: mqtt.connect, broker: cfg.broker, code, name: cfg.name })
        .promise.then((got) => state.enroll(got.pub, got.broker))
        .catch((e) => console.error('Pairing failed: ' + e.message))
        .finally(() => (state.pairCode = ''));
      return code;
    },
  };
  const refreshTray = (balloon) =>
    tray?.update({
      text: !cfg.dpub ? 'reach: not on a dashboard yet' : cfg.disabled ? 'reach: disabled' : `reach: ${cfg.name} is on your dashboard`.slice(0, 63),
      toggle: cfg.disabled ? 'Enable' : 'Disable',
      canToggle: !!cfg.dpub,
      auto: hasAutostart(),
      open: false,
      ...(balloon ? { balloon } : {}),
    });
  process.on('SIGINT', state.quit);
  process.on('SIGTERM', state.quit);

  if (cfg.dpub && !(background && cfg.disabled) && !serviceRunning) state.client = await startClient(cfg);

  if (background) {
    const server = await serveDashboard(cfg, servicePort, state);
    if (MAC && cfg.macPerms === 'ask' && process.env.XPC_SERVICE_NAME === AGENT_LABEL) setTimeout(() => askMacPermissions(cfg).catch(() => {}), 3000);
    if (PACKED && path.resolve(process.execPath) === INSTALLED) {
      for (const left of ['.old', '.bad']) fs.rm(SPARE + left, { force: true }, () => {});
      const start = () => spawn(INSTALLED, ['--background', '--port', String(servicePort)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      let updating = false;
      // Set once the new program is in place: a later check then only restarts. Fetching again would move the
      // new program aside, and on Windows fail on the old one, which is still running.
      let staged = null;
      const update = async () => {
        if (updating) return;
        updating = true;
        try {
          // "reach autoupdate" is run as another program, so the choice is read from the saved file.
          cfg.autoupdate = loadConfig().autoupdate;
          // Never in the middle of a command or a file transfer; the next check comes soon enough.
          if (cfg.autoupdate === false || state.client?.busy()) return;
          if (!staged) staged = await fetchUpdate(stamp, cfg.badUpdate);
          if (!staged || state.client?.busy()) return;
          tray?.close();
          await state.client?.stop();
          server.close();
          server.closeAllConnections?.();
          await sleep(300);
          start();
          // If the new program does not come up, go back to this one rather than leave the machine off the
          // dashboard, and do not try that version again.
          let up = false;
          for (let i = 0; i < 80 && !up; i++) up = (await local(servicePort, 'ping'))?.reach === staged || (await sleep(250));
          if (!up) {
            cfg.badUpdate = staged;
            saveConfig(cfg);
            fs.rmSync(SPARE + '.bad', { force: true });
            fs.renameSync(INSTALLED, SPARE + '.bad');
            fs.renameSync(SPARE + '.old', INSTALLED);
            prepareApp();
            start();
          }
          process.exit(0);
        } catch {
        } finally {
          updating = false;
        }
      };
      selfUpdate = update;
      setTimeout(update, Number(process.env.REACH_UPDATE_FIRST) || 60000);
      setInterval(update, UPDATE_EVERY);
    }
    tray = startTray(async (command) => {
      // The notification is for the person who just installed it; ordinary startups stay silent.
      if (command === 'ready') refreshTray(!flags.fresh ? '' : cfg.disabled ? 'reach is disabled. Right-click this icon to enable it.' : `"${cfg.name}" is on your dashboard. Right-click this icon to disable or quit.`);
      else if (command === 'open') state.openDashboard();
      else if (command === 'quit') state.quit();
      else if (command === 'autostart') {
        cfg.autostart = !hasAutostart();
        saveConfig(cfg);
        setAutostart(cfg.autostart, servicePort);
        refreshTray();
      } else if (command === 'toggle' && cfg.dpub) {
        cfg.disabled = !cfg.disabled;
        saveConfig(cfg);
        if (cfg.disabled) {
          await state.client?.stop();
          state.client = null;
        } else state.client = await startClient(cfg);
        refreshTray(cfg.disabled ? 'Disabled: this computer is off your dashboard until you enable it again.' : `"${cfg.name}" is back on your dashboard.`);
      }
    });
    return;
  }

  // A stamped program is a client and nothing else: it never opens a dashboard.
  if (stamp || cmd === 'client' || cmd === 'join') {
    if (!cfg.dpub) throw new Error('This machine is not on a dashboard yet. Run "reach pair", or use a client program downloaded from your dashboard.');
    return console.log(`reach ${PKG.version}: "${cfg.name}" is on your dashboard while this stays open. Ctrl+C stops it.`);
  }

  if (cmd === 'pair') {
    const code = state.startPairing();
    console.log(`\nTo put "${cfg.name}" on your dashboard, open the dashboard, choose "Add a machine" and enter this code:\n\n    ${code}\n`);
    if (!flags.noQr) {
      console.log('or scan this with the phone that has your dashboard:\n');
      qrcode.generate(PKG.homepage + '#pair=' + code, { small: true }, (q) => console.log(q.replace(/^/gm, '  ')));
    }
    return console.log('Waiting. Leave this open: afterwards the machine stays on the dashboard for as long as this runs.\n');
  }

  await serveDashboard(cfg, port, state);
  console.log(`reach ${PKG.version} dashboard: ${url}\n\nIt opens in your browser and asks for your password. Keep this window open while you use it.`);
  if (cfg.dpub) console.log(`"${cfg.name}" is also on the dashboard while this stays open.`);
  if (!flags.noOpen) state.openDashboard();
  refreshKit(cfg).catch(() => {});
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
