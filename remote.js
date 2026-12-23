// The dashboard from a terminal: lists machines, runs commands on them and copies files to and from them.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import mqtt from 'mqtt';
import { Controller, parseLink, lockKey, unlockKey } from './docs/core.js';

export const REMOTE = ['login', 'logout', 'machines', 'run', 'get', 'put'];
const USAGE = {
  run: 'Usage: reach run "<machine>" "<command>"',
  get: 'Usage: reach get "<machine>:<file>" [where to put it]',
  put: 'Usage: reach put <file> "<machine>:<folder or file>"',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const note = (s) => process.stderr.write(s);

// Asks on the terminal without showing what is typed. Also reads answers from a pipe, one per line.
export function prompter() {
  const silent = new Writable({ write: (_c, _e, cb) => cb() });
  const rl = readline.createInterface({ input: process.stdin, output: silent, terminal: !!process.stdin.isTTY });
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(question, show = false) {
      note(question);
      const { value, done } = await lines.next();
      note((show && value ? value : '') + '\n');
      if (done) throw new Error('Cancelled.');
      return value.trim();
    },
    close: () => rl.close(),
  };
}

// What another machine says about itself must not be able to steer this terminal.
const clean = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '?');

// The machine meant by a name: the exact one, or the only one whose name contains it.
export function pick(machines, name) {
  const want = name.toLowerCase();
  const exact = machines.filter((m) => m.name.toLowerCase() === want || m.id === want);
  const found = exact.length ? exact : machines.filter((m) => m.name.toLowerCase().includes(want));
  if (found.length > 1) throw new Error(`"${name}" fits more than one machine: ${found.map((m) => `${m.name} (${m.id})`).join(', ')}. The code in brackets works as a name too.`);
  return found[0];
}

// "machine:path". Only the first colon counts, since a Windows path has one too.
export function split(target, usage) {
  const i = target?.indexOf(':') ?? -1;
  if (i < 1) throw new Error(usage);
  return [target.slice(0, i), target.slice(i + 1)];
}

const absolute = (p, info) => (/^([\\/~]|[A-Za-z]:)/.test(p) ? p : info.home + info.sep + p);
const progress = (name) => {
  let last = -1;
  return (done, size) => {
    const pct = size ? Math.floor((done / size) * 100) : 100;
    if (process.stderr.isTTY && pct !== last) note(`\r${name}  ${(last = pct)}%`);
  };
};

async function connect(secret, broker) {
  const ctl = new Controller({ mqttConnect: mqtt.connect, broker, secret, onMachines: (list) => (ctl.list = list.map((m) => ({ ...m, name: clean(m.name), os: clean(m.os) }))) });
  ctl.list = [];
  await ctl.start();
  let timer;
  await Promise.race([ctl.link.ready, new Promise((_, no) => (timer = setTimeout(no, 30000, new Error('Could not reach the relay. Is this computer online?'))))]);
  clearTimeout(timer);
  return ctl;
}

// Anyone who has the address for adding machines can add one under any name. So a name only counts for the machine
// that had it when the person here said "yes, that one is mine": { id: name }.
const readKnown = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});

async function printMachines(ctl, file, ask) {
  // Machines answer within a moment; a slow network gets longer before it counts as none.
  for (let i = 0; i < 40 && (i < 12 || !ctl.list.length); i++) await sleep(250);
  const list = ctl.list;
  if (!list.length) return console.log('No machine is online right now.');
  const known = readKnown(file);
  const fresh = list.filter((m) => known[m.id] !== m.name);
  const width = Math.max(...list.map((m) => m.name.length));
  for (const m of list) {
    const twice = list.some((o) => o !== m && o.name.toLowerCase() === m.name.toLowerCase());
    const change = !fresh.includes(m) ? '' : known[m.id] ? `  NEW NAME, was ${known[m.id]}` : '  NEW';
    console.log(`${m.name.padEnd(width)}  ${m.os.padEnd(7)}  ${m.online ? 'online' : 'offline'}${twice || change ? '  ' + m.id : ''}${change}`);
  }
  if (!fresh.length) return;
  note('\nAnyone with the address for adding machines can add one, under any name. Only the ones you confirm can be used from here.\n');
  for (const m of fresh) {
    // No answer (a script, or Ctrl+C) is not a yes.
    const answer = await ask(`Is "${m.name}" (${m.os}, ${m.id}) yours? (y/N) `, true).catch(() => null);
    if (answer === null) break;
    if (/^(y|yes|s|sim)$/i.test(answer)) known[m.id] = m.name;
  }
  fs.writeFileSync(file + '.tmp', JSON.stringify(known, null, 2), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

async function find(ctl, name, file) {
  const known = readKnown(file);
  // Decided from the machines already shown, before asking who is online, so a newcomer cannot take the name.
  const m = pick(Object.entries(known).map(([id, n]) => ({ id, name: n })), name);
  if (!m) throw new Error(`"${name}" is not a machine you confirmed as yours. Run "reach machines" first.`);
  for (let i = 0; i < 60; i++, await sleep(250)) {
    const now = ctl.list.find((x) => x.id === m.id && x.online);
    if (now && now.name !== m.name) throw new Error(`${m.name} is now called ${now.name}. Run "reach machines" to confirm it, then use the new name.`);
    if (now) return { id: m.id, info: await ctl.info(m.id) };
  }
  throw new Error(`${m.name} is not online.`);
}

async function run(ctl, known, name, cmd) {
  const { id, info } = await find(ctl, name, known);
  const { r } = await ctl.call(id, 'exec', { cmd, cwd: info.home });
  let next = 0;
  let held = '';
  const write = (body) => {
    // A terminal ends lines with \r\n, which would get in the way of a program or file that reads the output here.
    // Only a Windows console needs it.
    if (!r.pty || (process.platform === 'win32' && process.stdout.isTTY)) return process.stdout.write(body);
    const text = held + Buffer.from(body).toString('latin1');
    held = text.endsWith('\r') ? '\r' : '';
    process.stdout.write(Buffer.from(text.slice(0, text.length - held.length).replaceAll('\r\n', '\n'), 'latin1'));
  };
  const feed = (off, body) => {
    if (off > next) note('\n[some output skipped]\n');
    const skip = Math.max(0, next - off);
    if (skip >= body.length) return;
    next = off + body.length;
    write(body.subarray(skip));
  };
  const input = (data) => ctl.call(id, 'stdin', { job: r.job }, data).catch(() => {});
  const interrupt = () => ctl.call(id, 'kill', { job: r.job }).catch(() => {});
  const keys = process.stdin.isTTY;
  if (keys) {
    // A real terminal there shows what is typed and understands Ctrl+C by itself, so every key goes straight to it.
    if (r.pty) process.stdin.setRawMode(true);
    process.stdin.on('data', input);
    // The password question left it paused.
    process.stdin.resume();
  }
  process.on('SIGINT', interrupt);
  let stop, catchUp;
  try {
    return await new Promise((resolve) => {
      // Fetches what was said before we listened, or while the connection was away.
      const tail = async () => {
        const t = await ctl.call(id, 'tail', { job: r.job });
        feed(t.r.from, t.body);
        if (!t.r.running) resolve(t.r.code);
      };
      const again = () => tail().catch((e) => e.code === 'REMOTE' && (note(clean(e.message) + '\n'), resolve(1)));
      stop = ctl.watchJob(id, r.job, (h, body) => (h.y === 'out' && h.off <= next ? feed(h.off, body) : h.y === 'exit' && h.end <= next ? resolve(h.code) : again()));
      again();
      catchUp = setInterval(again, 5000);
    });
  } finally {
    clearInterval(catchUp);
    stop();
    process.off('SIGINT', interrupt);
    if (held) process.stdout.write(held);
    if (keys) {
      process.stdin.off('data', input);
      if (r.pty) process.stdin.setRawMode(false);
      process.stdin.pause();
    }
  }
}

async function get(ctl, known, from, to = '.') {
  const [name, file] = split(from, USAGE.get);
  if (!file) throw new Error(USAGE.get);
  const { id, info } = await find(ctl, name, known);
  const base = file.split(info.sep === '\\' ? /[\\/]/ : '/').pop();
  const dir = fs.existsSync(to) && fs.statSync(to).isDirectory();
  // The name comes from another machine's path: it must stay a plain name here.
  if (dir && (!base || base === '.' || base === '..' || path.basename(base) !== base)) throw new Error('That is not a file: ' + file);
  const target = dir ? path.join(to, base) : to;
  const part = `${target}.reach-${process.pid}.part`;
  const fd = fs.openSync(part, 'wx');
  let open = true;
  try {
    let got = 0;
    const { size } = await ctl.download(id, absolute(file, info), { onChunk: (c) => { fs.writeSync(fd, c); got += c.length; }, onProgress: progress(base) });
    if (got !== size) throw new Error('The file changed while it was copied. Try again.');
    fs.closeSync(fd);
    open = false;
    fs.renameSync(part, target);
  } catch (e) {
    if (open) fs.closeSync(fd);
    fs.rmSync(part, { force: true });
    throw e;
  }
  note(process.stderr.isTTY ? '\r' : '');
  console.log(`Copied to ${path.resolve(target)}`);
}

async function put(ctl, known, file, to) {
  const [name, place] = split(to, USAGE.put);
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error('That is not a file: ' + file);
  const { id, info } = await find(ctl, name, known);
  let target = absolute(place, info);
  const folder = await ctl.call(id, 'resolve', { cwd: info.home, path: target }).then((x) => x.r.path, (e) => {
    if (e.code !== 'REMOTE' || /[\\/]$/.test(target)) throw e;
    return null;
  });
  if (folder) target = folder + (folder.endsWith(info.sep) ? '' : info.sep) + path.basename(file);
  const fh = await fs.promises.open(file, 'r');
  try {
    await ctl.upload(id, target, { size: st.size, read: async (off, len) => { const b = Buffer.alloc(len); return b.subarray(0, (await fh.read(b, 0, len, off)).bytesRead); } }, { onProgress: progress(path.basename(file)) });
  } finally {
    await fh.close();
  }
  note(process.stderr.isTTY ? '\r' : '');
  console.log(`Copied to ${clean(target)} on ${name}`);
}

// Returns the exit code. vault: the file that keeps the dashboard key, locked with a password.
export async function remote(cmd, args, vault) {
  // Not "machines.json": 0.6.1 kept machines there that nobody had confirmed.
  const known = path.join(path.dirname(vault), 'confirmed.json');
  if (cmd === 'logout') {
    fs.rmSync(vault, { force: true });
    fs.rmSync(known, { force: true });
    console.log('The dashboard key is no longer on this computer.');
    return 0;
  }
  if ((cmd === 'run' && args.length < 2) || (cmd === 'get' && !args.length) || (cmd === 'put' && args.length !== 2)) throw new Error(USAGE[cmd]);
  if (cmd === 'get') split(args[0], USAGE.get);
  if (cmd === 'put') split(args[1], USAGE.put);
  let p;
  const ask = (...a) => (p ??= prompter()).ask(...a);
  try {
    let key;
    if (cmd === 'login') {
      const { secret, broker } = parseLink(await ask('Paste the dashboard key (on the dashboard: Add a machine > Use it from a terminal). It stays hidden: '));
      if (!secret) throw new Error('That is the address for adding machines. This needs the dashboard key.');
      const password = await ask('Choose a password for it on this computer: ');
      if (password.length < 8) throw new Error('Use a password of at least 8 characters.');
      if ((await ask('The same password again: ')) !== password) throw new Error('The two passwords are not the same.');
      key = { key: secret, broker };
      fs.mkdirSync(path.dirname(vault), { recursive: true, mode: 0o700 });
      // Another dashboard has other machines.
      fs.rmSync(known, { force: true });
      fs.writeFileSync(vault + '.tmp', JSON.stringify(await lockKey(password, key)), { mode: 0o600 });
      fs.renameSync(vault + '.tmp', vault);
      console.log('Saved. Your machines:');
    } else {
      if (!fs.existsSync(vault)) throw new Error('Run "reach login" first: this computer does not have your dashboard key yet.');
      key = await unlockKey(process.env.REACH_PASSWORD || (await ask('Password: ')), JSON.parse(fs.readFileSync(vault, 'utf8')));
    }
    // From here on what is typed is for the program on the other machine.
    if (cmd === 'run') p?.close();
    return await act(cmd, args, key, known, ask);
  } finally {
    p?.close();
  }
}

async function act(cmd, args, key, known, ask) {
  const ctl = await connect(key.key, key.broker);
  try {
    if (cmd === 'run') return await run(ctl, known, args[0], args.slice(1).join(' '));
    if (cmd === 'get') await get(ctl, known, args[0], args[1]);
    else if (cmd === 'put') await put(ctl, known, args[0], args[1]);
    else await printMachines(ctl, known, ask);
    return 0;
  } catch (e) {
    throw new Error(clean(e.message));
  } finally {
    ctl.stop();
  }
}
