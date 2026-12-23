import { spawn } from 'node:child_process';
const go = (label, f, a, opts = {}, input) => new Promise((r) => {
  const c = spawn(f, a, { detached: true, ...opts }); let o = '', e = '';
  c.stdout?.on('data', (d) => (o += d.toString('latin1'))); c.stderr?.on('data', (d) => (e += d.toString('latin1')));
  c.stdin?.on('error', () => {});
  if (input) for (const [ms, s] of input) setTimeout(() => (s === null ? c.stdin.end() : c.stdin.write(s)), ms);
  const t = setTimeout(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch {} e += '[TIMEOUT]'; }, 12000);
  c.on('close', (code, sig) => (clearTimeout(t), console.log(label, JSON.stringify({ code, sig, o, e })), r()));
});
const S = 'script', q = ['-q', '/dev/null'];
go('exit3 socket stdin', S, [...q, 'sh', '-c', 'tty; exit 3']);
go('exit3 stdin ignore', S, [...q, 'sh', '-c', 'tty; exit 3'], { stdio: ['ignore', 'pipe', 'pipe'] });
// cat | script : a real pipe as stdin
const P = 'cat | script -q /dev/null "$0" -c "$1"';
go('via cat exit3', 'sh', ['-c', P, 'sh', 'tty; exit 3']);
go('via cat exit3 eof', 'sh', ['-c', P, 'sh', 'tty; exit 3'], {}, [[100, null]]);
go('via cat input', 'sh', ['-c', P, 'sh', 'printf "name? "; read n; echo "got $n"'], {}, [[1000, 'bob\n']]);
go('via cat ctrlC', 'sh', ['-c', P, 'sh', 'sleep 9; echo no'], {}, [[1000, '\x03']]);
// python/expect alternatives present on every Mac?
go('which', 'sh', ['-c', 'ls -l /usr/bin/expect /usr/bin/perl /usr/bin/ruby /usr/bin/script /usr/bin/python3; sw_vers']);
const X = 'log_user 1; set timeout -1; eval spawn -noecho [lrange $argv 0 end]; interact; exit [lindex [wait] 3]';
go('expect exit3', '/usr/bin/expect', ['-c', X, '--', 'sh', '-c', 'exit 3']);
const N = '{ cat <&3 2>/dev/null & } 3<&0 | exec /usr/bin/script -q /dev/null "$0" -lc "$1"';
for (const sh of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
  go('NEW exit3 ' + sh, '/bin/sh', ['-c', N, sh, 'tty; exit 3']);
  go('NEW input ' + sh, '/bin/sh', ['-c', N, sh, 'printf "name? "; read n; echo "got $n"'], {}, [[1500, 'bob\n']]);
  go('NEW ctrlC ' + sh, '/bin/sh', ['-c', N, sh, 'sleep 9; echo no'], {}, [[1500, '\x03']]);
  go('NEW eof ' + sh, '/bin/sh', ['-c', N, sh, 'cat'], {}, [[1500, 'x\n'], [1600, null]]);
}
