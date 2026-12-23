// End-to-end check against the real relay: starts real programs, then drives them like the dashboard page does.
//   node test/e2e.js                      tests the source
//   REACH_BIN=dist/... node test/e2e.js   tests a built executable (also covers stamped client programs)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import nodeCrypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mqtt from 'mqtt';

if (!globalThis.crypto) globalThis.crypto = nodeCrypto.webcrypto;
const { Controller, newSecret, publicOf, fleetBase, channelKey, seal, pairOffer, updateCommand, DEFAULT_BROKER } = await import('../docs/core.js');

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// The real path: a Mac's temporary folder is a link, and the program compares where it runs from.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reach-test-')));
const work = path.join(tmp, 'work');
fs.mkdirSync(work);
const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
// Where a client installs itself (inside an app bundle on a Mac).
const installedIn = (home) => (process.platform === 'darwin' ? path.join(home, 'Reach.app', 'Contents', 'MacOS', 'reach') : path.join(home, 'bin', win ? 'reach.exe' : 'reach'));
const BIN = process.env.REACH_BIN && path.resolve(process.env.REACH_BIN);
const PORT = Number(process.env.REACH_TEST_PORT) || 7790 + Math.floor(Math.random() * 100);
const children = [];
const reach = (args, home, opts = {}) => {
  // A real background client may be running on this computer; keep the test's programs from deferring to it.
  const env = { ...process.env, REACH_HOME: path.join(tmp, home), REACH_SERVICE_PORT: String(PORT + 9), ...opts.env };
  const child = BIN ? spawn(BIN, args, { ...opts, env }) : spawn(process.execPath, [path.join(root, 'reach.js'), ...args], { ...opts, env });
  children.push(child);
  return child;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 30000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) if (await fn()) return;
  throw new Error('timed out waiting for ' + what);
};
// Plain HTTP so the test can set any header, including Host.
const local = (method, url, headers = {}, body) =>
  new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${PORT}${url}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });

// A Mac does not run a program that was changed after it was signed.
const signed = (program) => {
  if (!mac) return program;
  const file = path.join(tmp, 'to-sign');
  fs.writeFileSync(file, program, { mode: 0o755 });
  assert.equal(spawnSync('codesign', ['--force', '--sign', '-', file]).status, 0, 'signed again');
  return fs.readFileSync(file);
};

// A Mac's startup service would not see the test's environment, so there the client is started without it.
const noService = (home) => {
  if (!mac) return;
  fs.mkdirSync(path.join(tmp, home), { recursive: true });
  fs.writeFileSync(path.join(tmp, home, 'config.json'), JSON.stringify({ autostart: false }));
};
// A Mac with Full Disk Access does not update itself, and a test computer may have it. This home folder refuses
// what a Mac without it would refuse.
const noAccess = {};
if (mac) {
  noAccess.HOME = path.join(tmp, 'machome');
  fs.mkdirSync(path.join(noAccess.HOME, 'Library', 'Application Support', 'com.apple.TCC'), { recursive: true });
  fs.chmodSync(path.join(noAccess.HOME, 'Library', 'Application Support', 'com.apple.TCC'), 0);
  // Like every Mac it has a keychain of its own on the list of keychains, which macOS keeps in Preferences.
  fs.mkdirSync(path.join(noAccess.HOME, 'Library', 'Preferences'));
  const own = path.join(noAccess.HOME, 'login.keychain-db');
  for (const a of [['create-keychain', '-p', '', own], ['list-keychains', '-d', 'user', '-s', own]]) spawnSync('security', a, { env: { ...process.env, ...noAccess } });
}
// macOS ties the permissions a program was given to its signature.
const signatureHolds = (installed) => {
  if (!mac) return;
  const v = spawnSync('codesign', ['--verify', '--strict', path.resolve(installed, '../../..')], { encoding: 'utf8' });
  assert.equal(v.status, 0, 'the app signature still holds: ' + v.stderr);
  const d = spawnSync('codesign', ['-d', '-r-', path.resolve(installed, '../../..')], { encoding: 'utf8' });
  assert.match(d.stdout + d.stderr, /certificate leaf/, 'signed with the certificate that later versions share');
};

const secret = await newSecret();
const pub = publicOf(secret);
const steps = [];
const step = (name, fn) => steps.push([name, fn]);

let ctl, id, machines = [];
const online = (name) => machines.find((m) => m.online && m.name === name);
const collect = async (job, agent = id) => {
  let text = '', code;
  const stop = ctl.watchJob(agent, job, (h, b) => (h.y === 'exit' ? (code = h.code) : (text += Buffer.from(b).toString())));
  await until(() => code !== undefined, 'job exit');
  stop();
  return { text, code };
};

// A stand-in ffmpeg that writes tiny "JPEG" frames (FF D8 .. FF D9) until it is killed.
const fakeBin = path.join(tmp, 'fakebin');
if (!win) {
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'ffmpeg'), '#!/bin/sh\n[ "$1" = -version ] && exit 0\necho $$ > "' + path.join(tmp, 'ffmpeg.pid') + '"\nwhile :; do printf \'\\377\\330frame\\377\\331\'; sleep 0.1; done\n', { mode: 0o755 });
  process.env.PATH = fakeBin + path.delimiter + process.env.PATH;
}

step('a client appears on the dashboard', async () => {
  fs.mkdirSync(path.join(tmp, 'home'));
  fs.writeFileSync(path.join(tmp, 'home', 'config.json'), JSON.stringify({ dpub: pub }));
  reach(['client', '--name', 'test box'], 'home', { stdio: 'ignore' });
  ctl = new Controller({ mqttConnect: mqtt.connect, secret, onMachines: (m) => (machines = m) });
  await ctl.start();
  await until(() => online('test box'), 'presence');
  id = online('test box').id;
  const info = await ctl.info(id);
  assert.equal(info.home, os.homedir());
  assert.ok(info.roots.length > 0);
  const saved = fs.readFileSync(path.join(tmp, 'home', 'config.json'), 'utf8');
  assert.ok(!saved.includes(secret), 'the client never has the dashboard secret');
});

step('folders: create, list, rename, delete', async () => {
  await ctl.call(id, 'mkdir', { path: path.join(work, 'a') });
  await ctl.call(id, 'mv', { from: path.join(work, 'a'), to: path.join(work, 'b') });
  const { r } = await ctl.call(id, 'ls', { path: work });
  assert.deepEqual(r.entries.map((e) => [e.n, e.d]), [['b', true]]);
  assert.equal(r.parent, tmp);
  await ctl.call(id, 'rm', { path: path.join(work, 'b') });
  assert.equal(fs.readdirSync(work).length, 0);
  await assert.rejects(ctl.call(id, 'ls', { path: path.join(work, 'missing') }), /ENOENT/);
});

step('upload and download round-trip (1.2 MB, plus empty file)', async () => {
  for (const size of [1200003, 0]) {
    const data = nodeCrypto.randomBytes(size);
    const file = path.join(work, 'blob-' + size);
    await ctl.upload(id, file, { size, read: async (off, len) => data.subarray(off, off + len) });
    assert.ok(fs.readFileSync(file).equals(data), 'uploaded bytes match');
    assert.deepEqual(fs.readdirSync(work).filter((n) => n.includes('.part')), []);
    const parts = [];
    const meta = await ctl.download(id, file, { onChunk: (c) => parts.push(Buffer.from(c)) });
    assert.equal(meta.size, size);
    assert.ok(Buffer.concat(parts).equals(data), 'downloaded bytes match');
  }
});

step('run a command and stream its output', async () => {
  const { r } = await ctl.call(id, 'exec', { cmd: 'echo olá-from-reach && exit 3', cwd: work });
  const out = await collect(r.job);
  assert.match(out.text, /olá-from-reach/);
  assert.equal(out.code, 3);
  const tail = await ctl.call(id, 'tail', { job: r.job });
  assert.match(Buffer.from(tail.body).toString(), /olá-from-reach/);
  assert.equal(tail.r.running, false);
});

step('commands run in the requested folder', async () => {
  fs.writeFileSync(path.join(work, 'marker.txt'), 'x');
  const { r } = await ctl.call(id, 'exec', { cmd: win ? 'dir /b' : 'ls', cwd: work });
  assert.match((await collect(r.job)).text, /marker\.txt/);
  assert.equal((await ctl.call(id, 'resolve', { cwd: work, path: '..' })).r.path, tmp);
});

step('stdin reaches a running job, and kill stops one', async () => {
  const a = await ctl.call(id, 'exec', { cmd: win ? 'findstr x' : 'cat', cwd: work });
  const done = collect(a.r.job);
  await ctl.call(id, 'stdin', { job: a.r.job, eof: true }, Buffer.from('x-typed-on-phone\n'));
  assert.match((await done).text, /x-typed-on-phone/);

  const b = await ctl.call(id, 'exec', { cmd: win ? 'ping -n 60 127.0.0.1' : 'sleep 60', cwd: work });
  const killed = collect(b.r.job);
  await sleep(500);
  assert.equal((await ctl.call(id, 'jobs')).r.find((j) => j.job === b.r.job).running, true);
  await ctl.call(id, 'kill', { job: b.r.job });
  assert.notEqual((await killed).code, 0);
});

if (mac || (!win && spawnSync('script', ['--version']).status === 0))
  step('commands run in a real terminal: prompts appear and Ctrl+C interrupts', async () => {
    const a = await ctl.call(id, 'exec', { cmd: 'tty && printf "name? " && read n && echo "got $n"', cwd: work });
    assert.equal(a.r.pty, true);
    const done = collect(a.r.job);
    await sleep(1500);
    await ctl.call(id, 'stdin', { job: a.r.job }, Buffer.from('bob\n'));
    const out = await done;
    assert.match(out.text, /\/dev\/(pts|tty)/);
    assert.match(out.text, /name\? [\s\S]*got bob/);
    assert.equal(out.code, 0);
    const b = await ctl.call(id, 'exec', { cmd: 'sleep 60; echo not-interrupted', cwd: work });
    const stopped = collect(b.r.job);
    await sleep(1000);
    await ctl.call(id, 'stdin', { job: b.r.job }, Buffer.from('\x03'));
    const end = await stopped;
    // Apple's "script" reports the bare signal number.
    assert.equal(end.code, mac ? 2 : 130);
    assert.doesNotMatch(end.text, /not-interrupted/);
    assert.equal((await ctl.call(id, 'jobs')).r.find((j) => j.job === a.r.job).pty, true);
  });

step('a connection that died is noticed and replaced at once', async () => {
  const t0 = Date.now();
  // Silence the connection without closing it, like a phone that slept.
  const stream = ctl.link.client.stream;
  stream.write = () => true;
  ctl.wake();
  const { r } = await ctl.call(id, 'jobs');
  assert.ok(Array.isArray(r));
  assert.notEqual(ctl.link.client.stream, stream, 'a new connection was made');
  assert.ok(Date.now() - t0 < 12000, 'recovered quickly, took ' + (Date.now() - t0) + ' ms');
});

step('a goodbye left by the connection a client did not keep does not make it look offline', async () => {
  const m = online('test box');
  assert.ok(m.c === 0 || m.c === 1, 'the client says which connection it uses');
  ctl._presence(id, { y: 'bye', boot: m.boot, c: 1 - m.c, ts: Date.now() });
  assert.ok(online('test box'), 'still online');
  ctl._presence(id, { y: 'bye', boot: m.boot, c: m.c, ts: Date.now() });
  assert.ok(!online('test box'), 'a goodbye from the connection in use counts');
  await ctl.link.publish(`${ctl.base}/who`, async () => new Uint8Array(0), 0);
  await until(() => online('test box'), 'the client announcing itself again');
});

if (!win)
  step('watching the screen streams frames until cancelled, and stops the capture', async () => {
    const frames = [];
    const res = await ctl.call(id, 'watch', { src: 'screen' }, null, { keep: true, onEv: (h, b) => h.seq !== undefined && frames.push(Buffer.from(b)) });
    await until(() => frames.length >= 3, 'frames');
    assert.deepEqual([...frames[0]], [0xff, 0xd8, ...Buffer.from('frame'), 0xff, 0xd9]);
    const pid = Number(fs.readFileSync(path.join(tmp, 'ffmpeg.pid'), 'utf8'));
    await ctl.call(id, 'ack', { x: res.id });
    await ctl.call(id, 'cancel', { x: res.id });
    res.done();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'ffmpeg to be stopped', 5000);
    await assert.rejects(ctl.call(id, 'watch', { src: 'nope' }), /Unknown source/);
  });

step('from a terminal: log in, list machines, run a command, copy files both ways', async () => {
  const cli = (args, { input, ...env } = {}) =>
    new Promise((done) => {
      const c = reach(args, 'home-cli', { env: { REACH_PASSWORD: 'correct horse', ...env } });
      let out = '', err = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (err += d));
      c.on('close', (code) => done({ code, out, err }));
      c.stdin.end(input || '');
    });
  assert.match((await cli(['machines'])).err, /reach login/, 'says what to do first');
  const link = 'https://example.test/#k=' + secret;
  assert.match((await cli(['login'], { input: `${link}\ncorrect horse\nother horse\n` })).err, /not the same/);
  assert.match((await cli(['login'], { input: `https://example.test/#p=${pub}\n` })).err, /needs the dashboard key/);
  const unsure = await cli(['login'], { input: `${link}\ncorrect horse\ncorrect horse\n` });
  assert.equal(unsure.code, 0, unsure.err);
  assert.match(unsure.out, /test box .*NEW/, 'the first list is not trusted by itself');
  assert.match((await cli(['run', 'test box', 'echo x'])).err, /not a machine you confirmed/);
  const login = await cli(['login'], { input: `${link}\ncorrect horse\ncorrect horse\ny\n` });
  assert.equal(login.code, 0, login.err);
  assert.match(login.out, /test box +\S+ +online/);
  const vault = fs.readFileSync(path.join(tmp, 'home-cli', 'dashboard.json'), 'utf8');
  assert.ok(!vault.includes(secret) && !login.out.includes(secret) && !login.err.includes(secret), 'the key is never stored or shown in the clear');
  if (!win) assert.equal(fs.statSync(path.join(tmp, 'home-cli', 'dashboard.json')).mode & 0o77, 0);
  fs.writeFileSync(path.join(work, 'from there.txt'), 'olá');
  const here = path.join(tmp, 'here');
  fs.mkdirSync(here);
  fs.writeFileSync(path.join(here, 'big.bin'), nodeCrypto.randomBytes(300001));
  const [wrong, ran, usage, missing, got, sent, gone] = await Promise.all([
    cli(['machines'], { REACH_PASSWORD: 'wrong' }),
    cli(['run', 'TEST BOX', 'echo one&& echo two&& exit 7']),
    cli(['get', 'no-machine-here']),
    cli(['get', 'test box:' + path.join(work, 'missing.txt'), here]),
    cli(['get', 'test box:' + path.join(work, 'from there.txt'), here]),
    cli(['put', path.join(here, 'big.bin'), 'test box:' + work]),
    cli(['run', 'nobody', 'echo x']),
  ]);
  assert.match(wrong.err, /Wrong password/);
  assert.equal(ran.code, 7, ran.err);
  assert.equal(ran.out.replaceAll('\r\n', '\n'), 'one\ntwo\n');
  assert.match(usage.err, /Usage: reach get/);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /ENOENT/);
  assert.equal(got.code, 0, got.err);
  assert.equal(fs.readFileSync(path.join(here, 'from there.txt'), 'utf8'), 'olá');
  assert.equal(sent.code, 0, sent.err);
  assert.ok(fs.readFileSync(path.join(work, 'big.bin')).equals(fs.readFileSync(path.join(here, 'big.bin'))));
  assert.match(gone.err, /"nobody" is not a machine you confirmed/);
  assert.deepEqual(fs.readdirSync(here).filter((n) => n.endsWith('.part')), [], 'nothing half-copied is left');
  const long = await cli(['run', 'test box', win ? 'for /l %i in (1,1,20000) do @echo %i' : 'seq 20000']);
  assert.equal(long.out.replaceAll('\r\n', '\n'), Array.from({ length: 20000 }, (_, i) => i + 1 + '\n').join(''), 'long output arrives complete');
  if (process.platform === 'linux') {
    // In a real terminal: the password question first, then what is typed goes to the program over there.
    const typed = async (cmd, when, keys) => {
      const c = spawn('script', ['-qec', `'${BIN || process.execPath}' ${BIN ? '' : `'${path.join(root, 'reach.js')}'`} run 'test box' '${cmd}'`, '/dev/null'], { env: { ...process.env, REACH_HOME: path.join(tmp, 'home-cli'), REACH_PASSWORD: '' } });
      children.push(c);
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      const ended = new Promise((r) => c.on('close', r));
      await until(() => out.includes('Password: '), 'password question');
      c.stdin.write('correct horse\r');
      await until(() => out.includes(when), 'the program over there');
      c.stdin.write(keys);
      const code = await ended;
      assert.ok(!out.includes('correct horse'), 'the password is not shown');
      return { code, out };
    };
    const [asked, stopped] = await Promise.all([typed('printf "name? "; read n; echo "got $n"; exit 5', 'name? ', 'bob\r'), typed('echo ready; sleep 60; echo not-interrupted', 'ready', '\x03')]);
    assert.equal(asked.code, 5);
    assert.match(asked.out, /got bob/);
    assert.equal(stopped.code, 130);
    assert.doesNotMatch(stopped.out, /not-interrupted/);
  }
  // Someone who has the address adds a machine under the same name, with codes for the terminal in another one.
  for (const [home, name] of [['home-fake', 'Test Box'], ['home-esc', 'evil\x1b[2Jbox']]) {
    fs.mkdirSync(path.join(tmp, home));
    fs.writeFileSync(path.join(tmp, home, 'config.json'), JSON.stringify({ dpub: pub, name }));
  }
  const fakes = ['home-fake', 'home-esc'].map((home) => reach(['client'], home, { stdio: 'ignore' }));
  await until(() => online('Test Box') && machines.some((m) => m.online && m.name.startsWith('evil')), 'the impostors online');
  fs.writeFileSync(path.join(here, 'secret.txt'), 'x');
  const mine = await cli(['run', 'test box', win ? 'echo %REACH_HOME%' : 'echo $REACH_HOME']);
  assert.equal(mine.out.trim(), path.join(tmp, 'home'), 'the machine seen first keeps the name');
  assert.match((await cli(['put', path.join(here, 'secret.txt'), 'evil:' + work])).err, /not a machine you confirmed/);
  assert.equal((await cli(['machines'])).out.match(/NEW$/gm)?.length, 2);
  const list = await cli(['machines'], { input: 'n\nn\n' });
  assert.equal(list.out.match(/NEW$/gm)?.length, 2, 'still new after being listed: ' + list.out);
  assert.ok(!list.out.includes('\x1b') && list.out.includes('evil?[2Jbox'), 'no codes reach the terminal');
  const still = await cli(['run', 'test box', win ? 'echo %REACH_HOME%' : 'echo $REACH_HOME']);
  assert.equal(still.out.trim(), path.join(tmp, 'home'), 'a machine that was not confirmed changes nothing');
  await cli(['machines'], { input: 'y\ny\n' });
  assert.match((await cli(['run', 'test box', 'echo x'])).err, /more than one machine/);
  const byId = await cli(['run', id, win ? 'echo %REACH_HOME%' : 'echo $REACH_HOME']);
  assert.equal(byId.out.trim(), path.join(tmp, 'home'), byId.err);
  for (const c of fakes) c.kill();
  assert.equal((await cli(['logout'])).code, 0);
  assert.ok(!fs.existsSync(path.join(tmp, 'home-cli', 'dashboard.json')));
});

step('machine names and machine:file are read safely', async () => {
  const { pick, split } = await import('../remote.js');
  const list = ['MacBook de Ana', 'PC', 'PC do Rui'].map((name) => ({ name }));
  assert.equal(pick(list, 'macbook de ana').name, 'MacBook de Ana');
  assert.equal(pick(list, 'ana').name, 'MacBook de Ana');
  assert.equal(pick(list, 'pc').name, 'PC', 'an exact name wins');
  assert.throws(() => pick([list[1], list[2]], 'p'), /more than one/);
  assert.equal(pick(list, 'zé'), undefined);
  assert.deepEqual(split('PC:C:\\x\\y.txt', 'u'), ['PC', 'C:\\x\\y.txt']);
  assert.throws(() => split(':x', 'usage'), /usage/);
});

step('saved scripts persist on the machine', async () => {
  await ctl.call(id, 'scripts.set', { scripts: [{ name: 'hello', cmd: 'echo hi', cwd: work }] });
  assert.deepEqual((await ctl.call(id, 'scripts.get')).r, [{ name: 'hello', cmd: 'echo hi', cwd: work }]);
});

step('a client that was not installed in the background refuses to update itself', async () => {
  await assert.rejects(ctl.call(id, 'update'), /not installed as a background client/);
});

step('kit does not replace a dashboard without a yes', async () => {
  const home = path.join(tmp, 'home-kit');
  const dir = path.join(tmp, 'kit-asks');
  const target = (win ? 'windows' : 'linux') + '-x64';
  const file = path.join(dir, 'reach-client-' + target + (win ? '.exe' : ''));
  fs.mkdirSync(home);
  fs.mkdirSync(dir);
  const kit = (input) =>
    new Promise((done) => {
      const c = reach(['kit', dir, '--targets', target], 'home-kit', { stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      for (const s of [c.stdout, c.stderr]) s.on('data', (d) => (out += d));
      c.on('close', (code) => done({ code, out }));
      c.stdin.end(input);
    });
  const saved = () => JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  // Only client programs in the folder, then only a dashboard on this computer: either is enough to ask.
  fs.writeFileSync(path.join(home, 'config.json'), '{}');
  fs.writeFileSync(file, 'mine');
  for (const input of ['no\n', '', 'y\n']) {
    const r = await kit(input);
    assert.equal(r.code, 1);
    assert.match(r.out, /stays on the old one[\s\S]*Nothing was changed/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'mine');
  fs.rmSync(file);
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ dpub: pub }));
  assert.equal((await kit('no\n')).code, 1);
  assert.equal(saved().dpub, pub, 'still the same dashboard');
  assert.ok(!('pending' in saved()) && !fs.existsSync(file));
});

step('a machine joins with a pairing code', async () => {
  const second = reach(['pair', '--no-qr', '--name', 'paired box'], 'home2', { stdio: ['ignore', 'pipe', 'ignore'] });
  let out = '';
  second.stdout.on('data', (d) => (out += d));
  await until(() => /[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}/.test(out), 'pairing code');
  const code = out.match(/[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}/)[0];
  assert.equal(await pairOffer({ mqttConnect: mqtt.connect, code, pub }), 'paired box');
  await until(() => online('paired box'), 'paired machine online');
  second.kill();
});

step('the dashboard program serves the page only to its own page, and can add its own computer', async () => {
  reach(['--no-open', '--port', String(PORT), '--name', 'dash box'], 'home3', { stdio: 'ignore' });
  await until(() => local('GET', '/').then((r) => r.status === 200 && /<title>reach<\/title>/.test(r.body), () => false), 'dashboard page');
  const ok = { 'x-reach': '1' };
  assert.equal((await local('GET', '/api/status')).status, 403, 'needs the page header');
  assert.equal((await local('GET', '/api/status', { ...ok, 'sec-fetch-site': 'cross-site' })).status, 403, 'other sites are refused');
  assert.equal((await local('GET', '/', { host: 'evil.example' })).status, 403, 'other host names are refused');
  assert.equal((await local('POST', '/api/enroll', {}, { p: pub })).status, 403, 'cannot enrol without the page header');
  assert.equal(JSON.parse((await local('GET', '/api/status', ok)).body).enrolled, '');
  assert.equal((await local('POST', '/api/enroll', ok, { p: pub })).status, 200);
  await until(() => online('dash box'), 'dashboard computer online');
  assert.equal(JSON.parse((await local('GET', '/api/status', ok)).body).enrolled, pub);
});

if (BIN && !mac)
  step('a client program downloaded from the dashboard joins by itself and holds no secret', async () => {
    const target = JSON.parse((await local('GET', '/api/status', { 'x-reach': '1' })).body).target;
    const res = await local('GET', `/api/client?target=${target}&p=${pub}`, { 'sec-fetch-site': 'same-origin' });
    assert.equal(res.status, 200);
    assert.ok(!res.body.includes(secret), 'no dashboard secret inside');
    const exe = path.join(tmp, 'reach-client' + (win ? '.exe' : ''));
    fs.writeFileSync(exe, res.body, { mode: 0o755 });
    const run = spawn(exe, ['--foreground', '--name', 'client box'], { env: { ...process.env, REACH_HOME: path.join(tmp, 'home4') }, stdio: 'ignore' });
    children.push(run);
    await until(() => online('client box'), 'stamped client online');
    const box = online('client box').id;
    const { r } = await ctl.call(box, 'exec', { cmd: 'echo from-client', cwd: work });
    assert.match((await collect(r.job, box)).text, /from-client/);
    run.kill();
  });

if (BIN && !mac)
  step('kit: prepared dashboard and client program, key erased once the page has claimed it', async () => {
    const dir = path.join(tmp, 'kit');
    const kit = reach(['kit', dir, '--targets', (win ? 'windows' : 'linux') + '-' + process.arch], 'home5', { stdio: 'ignore' });
    assert.equal(await new Promise((r) => kit.on('close', r)), 0);
    const exe = fs.readdirSync(dir).map((f) => path.join(dir, f))[0];
    assert.match(path.basename(exe), /^reach-client-/);
    const port = PORT + 1;
    const desk = reach(['--no-open', '--port', String(port), '--name', 'kit desktop'], 'home5', { stdio: ['ignore', 'pipe', 'ignore'] });
    const call = async (method, name, body = {}) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/${name}`, { method, headers: { 'x-reach': '1', 'content-type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body) : undefined });
      return { status: res.status, ...(await res.json()) };
    };
    await until(() => call('GET', 'status').then((s) => s.pending === true, () => false), 'prepared dashboard');
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/claim`, { method: 'POST' })).status, 403, 'other pages cannot take the key');
    assert.equal((await call('POST', 'claim', { token: 'guess' })).status, 403, 'other local programs cannot take the key');
    // The program passes the token only to the browser page it opens itself; a stub "browser" captures it here.
    let out = '';
    desk.stdout.on('data', (d) => (out += d));
    await call('POST', 'open');
    await until(() => /#claim=[0-9a-f]{32}/.test(out), 'dashboard opened with a claim token');
    const { secret: kitSecret } = await call('POST', 'claim', { token: out.match(/#claim=([0-9a-f]{32})/)[1] });
    let list = [];
    const kitCtl = new Controller({ mqttConnect: mqtt.connect, secret: kitSecret, onMachines: (m) => (list = m) });
    await kitCtl.start();
    const run = spawn(exe, ['--foreground', '--name', 'kit client'], { env: { ...process.env, REACH_HOME: path.join(tmp, 'home6') }, stdio: 'ignore' });
    children.push(run);
    await until(() => ['kit desktop', 'kit client'].every((n) => list.some((m) => m.online && m.name === n)), 'kit computer and kit client online');
    kitCtl.stop();
    await call('POST', 'claimed');
    assert.equal((await call('GET', 'status')).pending, false);
    assert.equal((await call('POST', 'claim')).status, 404);
    assert.ok(!fs.readFileSync(path.join(tmp, 'home5', 'config.json'), 'utf8').includes(kitSecret), 'key erased from disk after claiming');
  });

if (BIN && !mac)
  step('a client program installs itself, runs in the background, starts with the computer, and can be stopped', async () => {
    const home = path.join(tmp, 'home7');
    const sport = PORT + 2;
    const env = { ...process.env, REACH_HOME: home, REACH_RUN_NAME: 'reach-selftest', REACH_NO_TRAY: process.env.REACH_TEST_TRAY ? '' : '1' };
    const exe = path.join(tmp, 'reach-client' + (win ? '.exe' : ''));
    const sh = (file, args) => new Promise((r) => { const c = spawn(file, args, { env, stdio: 'ignore' }); c.on('close', r); });
    const ping = () => fetch(`http://127.0.0.1:${sport}/api/ping`).then((r) => r.json(), () => null);
    const startup = () => (win ? spawnSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'reach-selftest']).stdout.toString() : fs.existsSync(path.join(os.homedir(), '.config/autostart/reach-selftest.desktop')) ? fs.readFileSync(path.join(os.homedir(), '.config/autostart/reach-selftest.desktop'), 'utf8') : '');
    const installed = installedIn(home);
    try {
      assert.equal(await sh(exe, ['--name', 'background box', '--port', String(sport)]), 0, 'the program returns at once');
      assert.equal((await ping())?.clientOnly, true, 'the background client is running');
      await until(() => online('background box'), 'background client online');
      assert.ok(fs.existsSync(installed), 'installed copy exists');
      if (win) {
        const b = fs.readFileSync(installed);
        assert.equal(b.readUInt16LE(b.readUInt32LE(0x3c) + 92), 2, 'installed copy opens no console window');
      }
      assert.ok(startup().includes(installed) && startup().includes('--background'), 'registered to start with the computer');
      assert.equal((await fetch(`http://127.0.0.1:${sport}/`)).status, 404, 'a client serves no dashboard page');
      assert.equal(await sh(installed, ['autostart', 'off', '--port', String(sport)]), 0);
      assert.ok(!startup().includes(installed), 'startup entry removed');
      assert.equal(await sh(installed, ['stop', '--port', String(sport)]), 0);
      assert.equal(await ping(), null, 'stopped');
    } finally {
      await sh(installed, ['stop', '--port', String(sport)]).catch(() => {});
      if (win) spawnSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'reach-selftest', '/f']);
      else fs.rmSync(path.join(os.homedir(), '.config/autostart/reach-selftest.desktop'), { force: true });
    }
  });

if (BIN)
  step('join: one command puts a machine on the dashboard in the background (the Mac route)', async () => {
    const sport = PORT + 3;
    const env = { ...process.env, REACH_HOME: path.join(tmp, 'home8'), REACH_RUN_NAME: 'reach-selftest', REACH_NO_TRAY: '1' };
    const sh = (file, args) => new Promise((r) => spawn(file, args, { env, stdio: ['ignore', 'ignore', 'inherit'] }).on('close', r));
    const installed = installedIn(path.join(tmp, 'home8'));
    noService('home8');
    try {
      assert.equal(await sh(BIN, ['join', pub, '--name', 'joined box', '--port', String(sport)]), 0);
      await until(() => online('joined box'), 'joined machine online');
      const box = online('joined box').id;
      const { r } = await ctl.call(box, 'exec', { cmd: 'echo from-joined', cwd: work });
      assert.match((await collect(r.job, box)).text, /from-joined/);
      assert.notEqual(await sh(BIN, ['join', 'not-an-address', '--port', String(sport)]), 0, 'a bad address is refused');
    } finally {
      await sh(installed, ['stop', '--port', String(sport)]);
      await sh(installed, ['autostart', 'off', '--port', String(sport)]);
    }
  });

if (BIN)
  step('the background client installs a newer release by itself, and refuses one that is not what it claims', async () => {
    const sport = PORT + 4;
    const current = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
    const file = `reach-dashboard-${win ? 'windows' : mac ? 'macos' : process.platform}-${process.arch}${win ? '.exe' : ''}`;
    // The same program with only its version number changed stands in for the next release.
    const next = signed(Buffer.from(fs.readFileSync(BIN).toString('latin1').replaceAll(`"version":"${current}"`, '"version":"9.9.9"'), 'latin1'));
    let tag = '9.9.8';
    let served = 0;
    const releases = http.createServer((req, res) => {
      if (req.url === '/latest') return res.writeHead(302, { location: `http://127.0.0.1:${sport + 1}/tag/v${tag}` }).end();
      if (req.url !== '/latest/download/' + file) return res.writeHead(404).end();
      served++;
      res.writeHead(200).end(tag === '9.9.9' ? next : fs.readFileSync(BIN));
    });
    await new Promise((r) => releases.listen(sport + 1, '127.0.0.1', r));
    const env = { ...process.env, REACH_HOME: path.join(tmp, 'home9'), REACH_RUN_NAME: 'reach-selftest', REACH_NO_TRAY: '1', REACH_RELEASES: `http://127.0.0.1:${sport + 1}`, REACH_UPDATE_FIRST: '2000', REACH_UPDATE_EVERY: '4000', ...noAccess };
    const sh = (f, args) => new Promise((r) => spawn(f, args, { env, stdio: ['ignore', 'ignore', 'inherit'] }).on('close', r));
    const installed = installedIn(path.join(tmp, 'home9'));
    noService('home9');
    const version = async () => (await ctl.call(online('update box').id, 'info')).r.version;
    try {
      assert.equal(await sh(BIN, ['join', pub, '--name', 'update box', '--port', String(sport)]), 0);
      await until(() => online('update box'), 'client online');
      const box = online('update box').id;
      await until(() => served > 0, 'the release that is not what it claims was downloaded');
      await sleep(3000);
      assert.equal(await version(), current, 'a download reporting another version is not installed');
      assert.equal(served, 1, 'and it is not downloaded again');
      tag = '9.9.9';
      await until(async () => (await version().catch(() => '')) === '9.9.9', 'the client runs the new version', 60000);
      assert.equal(online('update box').id, box, 'it is still the same machine');
      signatureHolds(installed);
      const { r } = await ctl.call(box, 'exec', { cmd: 'echo after-update', cwd: work });
      assert.match((await collect(r.job, box)).text, /after-update/);
      assert.equal(await sh(installed, ['autoupdate', 'off', '--port', String(sport)]), 0);
    } finally {
      releases.close();
      await sh(installed, ['stop', '--port', String(sport)]);
      await sh(installed, ['autostart', 'off', '--port', String(sport)]);
    }
  });

const ownTarget = `${win ? 'windows' : mac ? 'macos' : process.platform}-${process.arch}`;
const exeName = (t) => t + (t.startsWith('windows') ? '.exe' : '');
const currentVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
// Stands in for the release page: the newest release is 9.9.9, which is this program with only its version changed.
// broken: that release answers --help but can no longer run in the background.
const fakeReleases = async (port, broken = false) => {
  let text = fs.readFileSync(BIN).toString('latin1').replaceAll(`"version":"${currentVersion}"`, '"version":"9.9.9"');
  if (broken) {
    assert.ok(text.includes('a === "--background"'));
    text = text.replaceAll('a === "--background"', 'a === "--backgroune"');
  }
  const next = signed(Buffer.from(text, 'latin1'));
  const r = { served: 0 };
  r.server = http.createServer((req, res) => {
    if (req.url === '/latest') return res.writeHead(302, { location: `http://127.0.0.1:${port}/tag/v9.9.9` }).end();
    if (req.url !== '/latest/download/reach-dashboard-' + exeName(ownTarget)) return res.writeHead(404).end();
    r.served++;
    res.writeHead(200).end(next);
  });
  await new Promise((ok) => r.server.listen(port, '127.0.0.1', ok));
  r.url = `http://127.0.0.1:${port}`;
  return r;
};
const config = (home) => JSON.parse(fs.readFileSync(path.join(tmp, home, 'config.json'), 'utf8'));
const exitOf = (child) => new Promise((r) => child.on('close', r));

if (BIN && !mac)
  step('clients: client programs for the dashboard this computer is already on, without a new dashboard', async () => {
    fs.mkdirSync(path.join(tmp, 'home10'));
    fs.writeFileSync(path.join(tmp, 'home10', 'config.json'), JSON.stringify({ dpub: pub }));
    const dir = path.join(tmp, 'clients');
    assert.equal(await exitOf(reach(['clients', dir, '--targets', ownTarget], 'home10', { stdio: 'ignore' })), 0);
    const exe = path.join(dir, 'reach-client-' + exeName(ownTarget));
    assert.ok(fs.existsSync(exe), 'client program made');
    const cfg = config('home10');
    assert.equal(cfg.dpub, pub, 'still the same dashboard');
    assert.ok(!('pending' in cfg), 'no new dashboard key');
    assert.deepEqual(cfg.kit, { folder: dir, targets: [ownTarget], version: currentVersion });
    const run = spawn(exe, ['--foreground', '--name', 'clients box'], { env: { ...process.env, REACH_HOME: path.join(tmp, 'home11') }, stdio: 'ignore' });
    children.push(run);
    await until(() => online('clients box'), 'client program from "reach clients" online');
    run.kill();
  });

if (BIN && !mac)
  step('the dashboard program brings the client programs it made to the newest release when it starts', async () => {
    const releases = await fakeReleases(PORT + 11);
    try {
      const desk = reach(['--no-open', '--port', String(PORT + 10), '--name', 'refresh desk'], 'home10', { stdio: 'ignore', env: { REACH_RELEASES: releases.url } });
      await until(() => config('home10').kit?.version === '9.9.9', 'client programs refreshed', 60000);
      const cfg = config('home10');
      assert.equal(cfg.dpub, pub, 'still the same dashboard');
      assert.ok(!('pending' in cfg), 'no new dashboard key');
      const exe = path.join(tmp, 'clients', 'reach-client-' + exeName(ownTarget));
      const data = fs.readFileSync(exe);
      assert.ok(data.includes('"version":"9.9.9"'), 'the client program is the new release');
      assert.ok(data.subarray(-200).toString('latin1').endsWith(`\n#REACH-CLIENT#p=${pub}#END#\n`), 'and still belongs to this dashboard');
      assert.deepEqual(fs.readdirSync(path.join(tmp, 'clients')), ['reach-client-' + exeName(ownTarget)], 'no partial files left');
      const run = spawn(exe, ['--foreground', '--name', 'refreshed box'], { env: { ...process.env, REACH_HOME: path.join(tmp, 'home11r') }, stdio: 'ignore' });
      children.push(run);
      await until(() => online('refreshed box'), 'refreshed client program online');
      assert.equal((await ctl.call(online('refreshed box').id, 'info')).r.version, '9.9.9');
      run.kill();
      desk.kill();
      await exitOf(desk);
      // Started again, the program finds nothing newer and leaves the client programs alone.
      const served = releases.served;
      const again = reach(['--no-open', '--port', String(PORT + 10), '--name', 'refresh desk'], 'home10', { stdio: ['ignore', 'pipe', 'ignore'], env: { REACH_RELEASES: releases.url } });
      let out = '';
      again.stdout.on('data', (d) => (out += d));
      await until(() => /dashboard: http/.test(out), 'dashboard program started again');
      await sleep(3000);
      assert.equal(releases.served, served, 'nothing downloaded again');
      again.kill();
    } finally {
      releases.server.close();
    }
  });

// Starts a background client through "join" with its own service port, and stops it again afterwards.
const background = async (home, sport, name, extra, fn, broken = false) => {
  const releases = await fakeReleases(sport + 1, broken);
  const env = { ...process.env, REACH_HOME: path.join(tmp, home), REACH_SERVICE_PORT: String(sport), REACH_RUN_NAME: 'reach-selftest', REACH_NO_TRAY: '1', REACH_RELEASES: releases.url, ...noAccess, ...extra };
  const sh = (f, args) => new Promise((r) => spawn(f, args, { env, stdio: ['ignore', 'ignore', 'inherit'] }).on('close', r));
  const installed = installedIn(path.join(tmp, home));
  noService(home);
  try {
    assert.equal(await sh(BIN, ['join', pub, '--name', name]), 0);
    await until(() => online(name), 'background client online');
    const box = online(name).id;
    const version = async () => (await ctl.call(box, 'info')).r.version;
    assert.equal(await version(), currentVersion);
    await fn({ box, version, sh, installed, releases, sport });
    assert.equal(online(name)?.id, box, 'it is still the same machine');
    signatureHolds(installed);
    const { r } = await ctl.call(box, 'exec', { cmd: 'echo after-update', cwd: work });
    assert.match((await collect(r.job, box)).text, /after-update/);
  } finally {
    releases.server.close();
    await sh(installed, ['stop']);
    await sh(installed, ['autostart', 'off']);
  }
};

if (BIN && !win)
  step('an older client is brought to the newest release through its terminal (Mac and Linux)', () =>
    background('home12', PORT + 12, 'old box', { TMPDIR: tmp }, async ({ box, version, sh, installed, releases, sport }) => {
      // Its own updates are off, so only the line sent through its terminal can update it. That line works in
      // TMPDIR, which is the test's folder here.
      assert.equal(await sh(installed, ['autoupdate', 'off']), 0);
      const cmd = updateCommand(ownTarget, pub, '', releases.url + '/latest/download/');
      const { r } = await ctl.call(box, 'exec', { cmd, cwd: work });
      assert.match((await collect(r.job, box)).text, /Updating reach in the background/);
      try {
        await until(async () => (await version().catch(() => '')) === '9.9.9', 'the client runs the new version', 60000);
      } catch (e) {
        const log = path.join(tmp, 'reach-update.log');
        throw new Error(e.message + '; reach-update.log: ' + (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '(none)'));
      }
      assert.equal(releases.served, 1);
      assert.match(fs.readFileSync(path.join(tmp, 'reach-update.log'), 'utf8'), /"old box" is on your dashboard/);
      assert.equal(config('home12').autoupdate, false, 'its choice is kept');
      assert.equal((await fetch(`http://127.0.0.1:${sport}/api/ping`).then((x) => x.json())).reach, '9.9.9', 'the new version runs in the background');
    })
  );

if (BIN && !win)
  step('a release that does not come up is undone: the machine stays on the dashboard (through its terminal)', () =>
    background(
      'home14',
      PORT + 16,
      'safe box',
      { TMPDIR: path.join(tmp, 'home14') },
      async ({ box, version, sh, installed, releases, sport }) => {
        assert.equal(await sh(installed, ['autoupdate', 'off']), 0);
        const { r } = await ctl.call(box, 'exec', { cmd: updateCommand(ownTarget, pub, '', releases.url + '/latest/download/'), cwd: work });
        await collect(r.job, box);
        await until(() => releases.served === 1, 'the release was downloaded');
        // The new program stops the old client, fails to start, and the old one is put back and started.
        await until(async () => (await fetch(`http://127.0.0.1:${sport}/api/ping`).then((x) => x.json(), () => null))?.reach === currentVersion && !fs.existsSync(path.join(tmp, 'home14', 'reach.prev')), 'the previous program runs again', 90000);
        await until(async () => (await version().catch(() => '')) === currentVersion, 'it answers on the dashboard', 30000);
      },
      true
    )
  );

if (BIN)
  step('a release that does not come up is undone: the machine stays on the dashboard (its own update)', () =>
    background(
      'home15',
      PORT + 18,
      'steady box',
      { REACH_UPDATE_FIRST: '100000000', REACH_UPDATE_EVERY: '100000000' },
      async ({ box, version, installed, releases, sport }) => {
        assert.deepEqual((await ctl.call(box, 'update')).r, { started: true });
        await until(() => config('home15').badUpdate === '9.9.9', 'the release was tried and given up', 90000);
        await until(async () => (await fetch(`http://127.0.0.1:${sport}/api/ping`).then((x) => x.json(), () => null))?.reach === currentVersion, 'the previous program runs again', 30000);
        await until(async () => (await version().catch(() => '')) === currentVersion, 'it answers on the dashboard', 30000);
        assert.ok(!fs.readFileSync(installed).toString('latin1').includes('"version":"9.9.9"'), 'the installed program is the previous one');
        assert.deepEqual((await ctl.call(box, 'update')).r, { started: true });
        await sleep(4000);
        assert.equal(releases.served, 1, 'that release is not downloaded again');
      },
      true
    )
  );

if (BIN)
  step('the dashboard can ask a background client to update now', () =>
    // Timers far away, so only the request can start the update.
    background('home13', PORT + 14, 'asked box', { REACH_UPDATE_FIRST: '100000000', REACH_UPDATE_EVERY: '100000000' }, async ({ box, version, sh, installed, releases }) => {
      assert.equal(await sh(installed, ['autoupdate', 'off']), 0);
      await assert.rejects(ctl.call(box, 'update'), /turned off/, 'refused while its updates are off');
      assert.equal(await sh(installed, ['autoupdate', 'on']), 0);
      await sleep(2000);
      assert.equal(releases.served, 0, 'nothing downloaded before it was asked');
      assert.equal(await version(), currentVersion);
      assert.deepEqual((await ctl.call(box, 'update')).r, { started: true });
      await until(async () => (await version().catch(() => '')) === '9.9.9', 'the client runs the new version', 60000);
      assert.equal(releases.served, 1);
    })
  );

step('knowing the dashboard address (what a client program holds) is not enough to control a machine', async () => {
  const base = await fleetBase(pub);
  const attacker = await newSecret();
  const spy = mqtt.connect(DEFAULT_BROKER);
  const seen = [];
  let agentPub;
  spy.on('message', (t, p) => (t.includes('/hello/') ? (agentPub = p.subarray(0, 65)) : seen.push(t)));
  await spy.subscribeAsync([`${base}/hello/${id}`, `${base}/${id}/re/+`], { qos: 1 });
  await spy.publishAsync(`${base}/who`, '');
  await until(() => agentPub, 'client public key');
  const key = await channelKey(attacker, new Uint8Array(agentPub));
  const topic = `${base}/${id}/to`;
  const f = 'c' + '0'.repeat(16);
  await spy.publishAsync(topic, Buffer.from(await seal(key, topic, { y: 'hello', f, c: 'x' })), { qos: 1 });
  await spy.publishAsync(topic, Buffer.from(await seal(key, topic, { y: 'req', f, s: 'x', n: 1, id: 'x', op: 'exec', a: { cmd: 'echo pwned > ' + path.join(work, 'pwned'), cwd: work } })), { qos: 1 });
  await sleep(3000);
  spy.end(true);
  assert.deepEqual(seen, [], 'the client did not answer');
  assert.equal(fs.existsSync(path.join(work, 'pwned')), false);

  let others = [];
  const other = new Controller({ mqttConnect: mqtt.connect, secret: attacker, onMachines: (m) => (others = m) });
  await other.start();
  await sleep(3000);
  other.stop();
  assert.equal(others.length, 0, 'another dashboard sees none of these machines');
});

step('a recorded command cannot be replayed', async () => {
  const topic = `${await fleetBase(pub)}/${id}/to`;
  const spy = mqtt.connect(DEFAULT_BROKER);
  const captured = [];
  spy.on('message', (_t, p) => captured.push(p));
  await spy.subscribeAsync(topic, { qos: 1 });
  const counter = path.join(work, 'counter');
  const { r } = await ctl.call(id, 'exec', { cmd: 'echo run >> ' + counter, cwd: work });
  await collect(r.job);
  await until(() => captured.length > 0, 'captured request');
  for (const p of [...captured]) await spy.publishAsync(topic, p, { qos: 1 });
  await sleep(2500);
  spy.end(true);
  assert.equal(fs.readFileSync(counter, 'utf8').trim().split(/\r?\n/).length, 1);
});

let failed = false;
try {
  for (const [name, fn] of steps) {
    const t0 = Date.now();
    try {
      await fn();
      console.log(`ok    ${name} (${Date.now() - t0} ms)`);
    } catch (e) {
      failed = true;
      console.log(`FAIL  ${name}\n      ${String(e.stack || e).split('\n').join('\n      ')}`);
      break;
    }
  }
} finally {
  ctl?.stop();
  for (const c of children) c.kill();
  await sleep(500);
  if (mac) fs.chmodSync(path.join(noAccess.HOME, 'Library', 'Application Support', 'com.apple.TCC'), 0o700);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(failed ? '\nFAILED' : '\nall passed');
process.exit(failed ? 1 : 0);
