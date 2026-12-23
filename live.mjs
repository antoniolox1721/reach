// CI only: the real upgrade on a Mac, released version -> this build, in the default folders through launchd.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execSync } from 'node:child_process';
import mqtt from 'mqtt';
import { Controller, newSecret, publicOf } from './docs/core.js';

const sleep = (n) => new Promise((r) => setTimeout(r, n));
const secret = await newSecret();
const pub = publicOf(secret);
let ms = [];
const ctl = new Controller({ mqttConnect: mqtt.connect, secret, onMachines: (m) => (ms = m) });
await ctl.start();
const until = async (f, w) => {
  for (let i = 0; i < 300; i++, await sleep(100)) if (await f()) return;
  throw new Error('timeout ' + w);
};
const run = async (cmd) => {
  const { r } = await ctl.call(ms[0].id, 'exec', { cmd, cwd: os.homedir() });
  let t = '', code;
  const stop = ctl.watchJob(ms[0].id, r.job, (h, b) => (h.y === 'exit' ? (code = h.code) : (t += Buffer.from(b))));
  await until(() => code !== undefined, cmd);
  stop();
  return { cmd, pty: r.pty, t, code };
};
const app = path.join(os.homedir(), '.reach/Reach.app');
const state = (label) => {
  console.log('==', label);
  for (const c of [`codesign --verify --strict ${app}`, `codesign -d -r- ${app}`, `ls -la ${app}/Contents/MacOS`, `launchctl print gui/$(id -u)/com.reach.client | grep -E 'state|pid|program'`, 'curl -s http://127.0.0.1:7701/api/ping']) {
    const r = spawnSync('sh', ['-c', c], { encoding: 'utf8' });
    console.log('$', c.slice(0, 40), r.status, (r.stdout + r.stderr).trim());
  }
};
const settled = async () => {
  // Right after a first install the service asks for camera and screen once, then restarts itself.
  const pid = () => spawnSync('sh', ['-c', 'launchctl print gui/$(id -u)/com.reach.client | grep "pid ="'], { encoding: 'utf8' }).stdout.trim();
  const perms = () => JSON.parse(fs.readFileSync(path.join(os.homedir(), '.reach/config.json'), 'utf8')).macPerms;
  let last = pid(), same = 0;
  console.log('before settling', last, perms());
  for (let i = 0; i < 40 && !(same >= 8 && perms() === 'done'); i++, await sleep(1000)) (pid() === last ? same++ : ((same = 0), (last = pid()), console.log('restarted', last)));
  console.log('settled', last, perms());
  await until(() => ctl.info(ms[0].id).then(() => true, () => false), 'answers after settling');
};
const keychains = () => spawnSync('security', ['list-keychains', '-d', 'user'], { encoding: 'utf8' }).stdout;
const keychainsBefore = keychains();
const join = (f) => console.log(execSync(`"${f}" join ${pub}`, { encoding: 'utf8' }).slice(0, 300));
if (fs.existsSync('old')) {
  fs.chmodSync('old', 0o755);
  join('./old');
  await until(() => ms[0]?.online, 'old online');
  const id = ms[0].id;
  await settled();
  state('released');
  console.log(await run('tty; exit 3'));
  join(process.env.REACH_BIN);
  await until(async () => (await ctl.info(id).catch(() => null))?.version && spawnSync('curl', ['-s', 'http://127.0.0.1:7701/api/ping'], { encoding: 'utf8' }).stdout.includes('"fda"'), 'new online');
  console.log('same machine', ms[0].id === id && ms.length === 1);
} else {
  join(process.env.REACH_BIN);
  await until(() => ms[0]?.online, 'online');
}
await settled();
state('this build');
console.log('keychain list unchanged', keychains() === keychainsBefore, keychainsBefore.trim());
for (const c of ['tty; echo $SHELL $TERM; echo "$PATH"; exit 3', 'false # note', 'sleep 0.2 &']) console.log(await run(c));
execSync(`"${app}/Contents/MacOS/reach" stop; "${app}/Contents/MacOS/reach" autostart off`, { stdio: 'inherit' });
process.exit(0);
