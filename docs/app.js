import { Controller, parseLink, newSecret, pairOffer, normalizePairCode, joinCommand, updateCommand, targetOf, newer, b64u } from './core.js';

const VAULT = 'reach.vault2';
const PAGES = 'https://antoniolox1721.github.io/reach/';
const PBKDF2_ITERATIONS = 600000;
const MAX_OPEN = 2 * 1024 * 1024;
const MAX_TERM = 300000;
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;

const te = new TextEncoder();
const $ = (s) => document.querySelector(s);
const view = $('#view');

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, '');
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
}

function toast(msg, bad = false) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, String(msg));
  $('#toasts').append(t);
  setTimeout(() => t.remove(), bad ? 6000 : 3000);
}
const fail = (e) => toast(e?.message || e, true);

const fmtSize = (n) => {
  if (n < 1024) return n + ' B';
  const u = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return n.toFixed(n < 10 ? 1 : 0) + ' ' + u[i];
};
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '');

// ---------- password vault: the key is stored only encrypted with the device password ----------

async function passwordKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function saveVault(password, secret) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const k = await passwordKey(password, salt, PBKDF2_ITERATIONS);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, te.encode(JSON.stringify(secret))));
  localStorage.setItem(VAULT, JSON.stringify({ v: 1, iter: PBKDF2_ITERATIONS, salt: b64u.enc(salt), iv: b64u.enc(iv), ct: b64u.enc(ct) }));
}

async function openVault(password) {
  const v = JSON.parse(localStorage.getItem(VAULT));
  const k = await passwordKey(password, b64u.dec(v.salt), v.iter);
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(v.iv) }, k, b64u.dec(v.ct));
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new Error('Wrong password.');
  }
}

// ---------- app state ----------

let ctl = null;
let secret = null;
let machines = [];
let current = null; // { id, name, info, tab, files, term }
let screen = 'boot';
let claimToken = ''; // proves this page was opened by the reach program, which lets it collect a prepared dashboard key
let pendingPair = null; // pairing code that arrived in the link, handled after unlock

// door: a sign-in screen, which shows the name itself, so the header bar is left out.
function setHeader(title, back, door = false) {
  $('header').hidden = door;
  $('#title').textContent = title;
  $('#back').hidden = !back;
  $('#lock').hidden = !ctl;
}

function setStatus(s) {
  $('#link').hidden = !ctl;
  $('#link').classList.toggle('on', s === 'online');
  $('#status').className = 'dot ' + (s === 'online' ? 'on' : s === 'offline' ? 'off' : '');
  $('#statustext').textContent = s === 'online' ? 'Connected' : 'Connecting…';
}

$('#back').addEventListener('click', () => history.back());
// A phone or laptop that slept may come back with a dead connection: check it at once instead of letting commands hang.
document.addEventListener('visibilitychange', () => document.hidden || ctl?.wake());
window.addEventListener('online', () => ctl?.wake());
$('#lock').addEventListener('click', lock);
window.addEventListener('popstate', () => {
  if (current) closeMachine();
  else if (screen === 'add') showMachines();
});

const mark = () => h('div', { class: 'mark' }, h('img', { src: 'icon.svg', alt: '' }), h('b', null, 'reach'));

// While this tab stays open the dashboard stays unlocked, so a reload (or a phone that put the tab to
// sleep) does not ask for the password again. Closing the tab or pressing Lock ends it.
const OPEN = 'reach.open';
const session = {
  get() {
    try {
      return JSON.parse(sessionStorage.getItem(OPEN));
    } catch {
      return null;
    }
  },
  set(s) {
    try {
      s ? sessionStorage.setItem(OPEN, JSON.stringify(s)) : sessionStorage.removeItem(OPEN);
    } catch {}
  },
};

function lock() {
  session.set(null);
  ctl?.stop();
  ctl = null;
  secret = null;
  current = null;
  machines = [];
  setStatus('');
  showUnlock();
}

// ---------- this computer's dashboard program (absent on the public page) ----------

let local = null;

async function api(name, body) {
  const res = await fetch('/api/' + name, { method: body ? 'POST' : 'GET', headers: { 'x-reach': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'The dashboard program refused that.');
  return data;
}

async function refreshLocal() {
  try {
    const status = await api('status');
    local = status.version ? status : null;
  } catch {
    local = null;
  }
}

function qrCanvas(text) {
  const q = window.qrcode(0, 'M');
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  const scale = 4;
  const size = (n + 8) * scale;
  const canvas = h('canvas', { class: 'qr', width: size, height: size });
  const g = canvas.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size, size);
  g.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (q.isDark(r, c)) g.fillRect((c + 4) * scale, (r + 4) * scale, scale, scale);
  return canvas;
}

// ---------- sign-in screens ----------

function showUnlock() {
  screen = 'unlock';
  setHeader('reach', false, true);
  const pw = h('input', { id: 'pw', type: 'password', autocomplete: 'current-password' });
  const msg = h('p', { class: 'error', role: 'alert' });
  const go = h('button', { class: 'primary wide', type: 'submit' }, 'Unlock');
  const form = h(
    'form',
    {
      class: 'door',
      onsubmit: async (e) => {
        e.preventDefault();
        go.disabled = true;
        msg.textContent = '';
        try {
          await connect(await openVault(pw.value));
        } catch (err) {
          msg.textContent = err.message;
          go.disabled = false;
        }
      },
    },
    mark(),
    h('div', { class: 'card' }, h('h2', null, 'Open your dashboard'), h('label', { for: 'pw' }, 'Password'), pw, msg, go),
    h(
      'button',
      {
        class: 'ghost danger small',
        type: 'button',
        onclick: () => {
          if (!confirm('Remove the dashboard from this device? If no other device has it, you lose access to your machines and must set them up again.')) return;
          localStorage.removeItem(VAULT);
          session.set(null);
          showSetup();
        },
      },
      'Forget this device'
    )
  );
  view.replaceChildren(form);
  pw.focus();
}

// mode 'create': new dashboard. mode 'import': an existing dashboard's key, typed or from a link.
// mode 'claim': a dashboard that "reach kit" prepared on this computer; only the password is missing.
function showSetup(mode = 'create', fromLink = null) {
  screen = 'setup';
  setHeader('reach', false, true);
  const hadVault = !!localStorage.getItem(VAULT);
  const claiming = mode === 'claim';
  const importing = mode === 'import';
  const key = h('input', { type: 'password', autocomplete: 'off', placeholder: 'Dashboard link or key' });
  const pw1 = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'At least 8 characters' });
  const pw2 = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Repeat the password' });
  const msg = h('p', { class: 'error', role: 'alert' });
  const go = h('button', { class: 'primary', type: 'submit' }, claiming ? 'Open my dashboard' : importing ? 'Save and open' : 'Create my dashboard');
  const form = h(
    'form',
    {
      class: 'door',
      onsubmit: async (e) => {
        e.preventDefault();
        msg.textContent = '';
        try {
          const parsed = importing ? fromLink || parseLink(key.value) : null;
          if (parsed && !parsed.secret) throw new Error('That is not a valid dashboard key.');
          if (pw1.value.length < 8) throw new Error('Use a password of at least 8 characters.');
          if (pw1.value !== pw2.value) throw new Error('The two passwords do not match.');
          go.disabled = true;
          let s;
          if (claiming) {
            const prepared = parseLink('#' + new URLSearchParams({ k: (await api('claim', { token: claimToken })).secret }));
            s = { key: prepared.secret, broker: local.broker || '' };
          } else s = parsed ? { key: parsed.secret, broker: parsed.broker } : { key: await newSecret(), broker: '' };
          await saveVault(pw1.value, s);
          // Only now that the key is locked with the password does the program erase its unprotected copy.
          if (claiming) await api('claimed', {});
          await refreshLocal();
          await connect(s);
        } catch (err) {
          msg.textContent = err.message;
          go.disabled = false;
        }
      },
    },
    mark(),
    h(
      'div',
      { class: 'card' },
      h('h2', null, claiming ? 'Choose your password' : importing ? 'Open your existing dashboard' : 'Create your dashboard'),
      importing
        ? h('p', null, fromLink ? 'Dashboard key received from the link. Only continue if you made this link yourself, on your own dashboard.' : 'Paste the link or key of your existing dashboard.')
        : claiming
          ? h('p', null, 'Your dashboard is ready. Choose the password that protects it. You type it each time you open the dashboard.')
          : h('p', null, 'One password protects it. You type it when you open the dashboard.'),
      claiming && hadVault && h('p', { class: 'error' }, 'This browser already has a dashboard. Continuing replaces it with the newly prepared one.'),
      fromLink && hadVault && h('p', { class: 'error' }, 'This device already has a dashboard. Continuing replaces it with the one from the link.'),
      fromLink?.broker && h('p', { class: 'small' }, 'This link uses a custom relay: ', h('code', null, fromLink.broker)),
      importing && !fromLink && h('label', null, 'Dashboard link or key'),
      importing && !fromLink && key,
      h('label', null, 'Password'),
      pw1,
      h('label', null, 'Repeat password'),
      pw2,
      msg,
      h('div', { class: 'row' }, go, (fromLink || claiming) && hadVault && h('button', { type: 'button', onclick: showUnlock }, 'Keep my dashboard'))
    ),
    !fromLink && !claiming && h('p', null, h('button', { class: 'ghost small', type: 'button', onclick: () => showSetup(importing ? 'create' : 'import') }, importing ? 'Create a new dashboard instead' : 'I already have a dashboard on another device')),
    !fromLink && !claiming && local && h('p', null, h('button', { class: 'ghost small', type: 'button', onclick: () => showPairHere().catch(fail) }, 'Only add this computer to a dashboard I have elsewhere')),
    h('p', { class: 'dim small' }, 'Your dashboard key is stored on this device only, locked with your password. Client programs never contain it.')
  );
  view.replaceChildren(form);
  (importing && !fromLink ? key : pw1).focus();
}

// For a computer that should only be a client: shows a one-time code to approve from the dashboard elsewhere.
async function showPairHere() {
  const { code } = await api('pair', {});
  screen = 'pairhere';
  setHeader('reach', false, true);
  const state = h('p', { class: 'dim' }, 'Waiting for you to approve it on your dashboard…');
  view.replaceChildren(
    h(
      'div',
      { class: 'door' },
      h('div', { class: 'card center' }, h('p', null, 'On your dashboard choose "Add a machine", then "It shows a code", and enter:'), h('p', { class: 'bigcode mono' }, code), h('p', { class: 'dim small' }, 'or scan it with the phone that has your dashboard'), qrCanvas(PAGES + '#pair=' + code), state),
      h('p', null, h('button', { class: 'ghost small', onclick: () => showSetup() }, 'Back'))
    )
  );
  const timer = setInterval(async () => {
    if (screen !== 'pairhere') return clearInterval(timer);
    await refreshLocal();
    if (local?.enrolled) {
      clearInterval(timer);
      state.className = '';
      state.textContent = 'Done. This computer is on your dashboard for as long as the program window stays open. You can close this tab.';
    }
  }, 2000);
}

async function connect(s) {
  secret = s;
  session.set(s);
  ctl = new Controller({
    mqttConnect: window.mqtt.connect,
    broker: s.broker || undefined,
    secret: s.key,
    onStatus: setStatus,
    onMachines: (list) => {
      machines = list;
      if (screen === 'machines') drawCards();
    },
  });
  await ctl.start();
  showMachines();
  if (pendingPair) {
    const code = pendingPair;
    pendingPair = null;
    addMachine(code, true);
  }
}

// Tells the machine that is showing this one-time code which dashboard it belongs to.
async function addMachine(input, fromLink = false) {
  let code;
  try {
    code = normalizePairCode(input);
  } catch (e) {
    return fail(e);
  }
  // A code typed here by hand needs no second question; one that arrived in a link does.
  if (fromLink && !confirm(`Add the machine showing code ${code} to your dashboard?`)) return;
  toast('Looking for the machine…');
  try {
    const name = await pairOffer({ mqttConnect: window.mqtt.connect, broker: secret.broker || undefined, code, pub: ctl.pub });
    toast(`Added "${name}". It will appear in the list in a moment.`);
  } catch (e) {
    fail(e);
  }
}

// ---------- machine list ----------

// Machines this device has opened before. Anything else is flagged, since a copied client program lets
// someone else's machine show up here (it cannot control anything, but you should not trust its files).
const seenMachines = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem('reach.seen') || '[]'));
  } catch {
    return new Set();
  }
};

const OS = { windows: ['Win', 'Windows PC'], mac: ['Mac', 'Mac'], linux: ['Lin', 'Linux'], wsl: ['WSL', 'Linux on Windows'], android: ['And', 'Android'] };
const cardList = h('div');

// Redraws only the machine cards, so presence updates never disturb anything else on the screen.
function drawCards() {
  const seen = seenMachines();
  const cards = machines.map((m) => {
    const [short, kind] = OS[m.os] || [m.os.slice(0, 3), m.os];
    return h(
      'button',
      { class: 'machine' + (m.online ? '' : ' offline'), 'aria-label': `${m.name}, ${kind}, ${m.online ? 'online' : 'offline'}`, onclick: () => openMachine(m) },
      h('span', { class: 'os', 'aria-hidden': 'true' }, short),
      h('span', { class: 'grow' }, h('div', { class: 'name' }, m.name), h('div', { class: 'state' }, h('span', { class: 'dot ' + (m.online ? 'on' : 'off') }), (m.online ? 'Online' : 'Offline') + ', ' + kind + (m.host && m.host !== m.name ? ', ' + m.host : ''))),
      !seen.has(m.id) && h('span', { class: 'badge', title: 'You have not opened this machine on this device before' }, 'new'),
      h('span', { class: 'go', 'aria-hidden': 'true' }, '›')
    );
  });
  cardList.replaceChildren(...(cards.length ? cards : [h('div', { class: 'empty' }, 'No machines yet. Add your first one below.')]));
}

function showMachines() {
  screen = 'machines';
  setHeader('My machines', false);
  drawCards();
  view.replaceChildren(
    h(
      'div',
      { class: 'pad' },
      cardList,
      h(
        'button',
        {
          class: 'primary wide',
          onclick: () => {
            history.pushState({ add: true }, '');
            showAdd();
          },
        },
        'Add a machine'
      )
    )
  );
}

const copyButton = (text, done) => h('button', { type: 'button', onclick: () => navigator.clipboard.writeText(text).then(() => toast(done), () => toast('Select the text and copy it by hand.', true)) }, 'Copy');

// One question (what are you adding?), then only the steps for that answer.
function showAdd() {
  screen = 'add';
  setHeader('Add a machine', true);
  const broker = secret.broker || '';
  const query = new URLSearchParams({ p: ctl.pub, ...(broker ? { b: broker } : {}) });
  const download = (target, label) => h('a', { class: 'button primary', href: '/api/client?target=' + target + '&' + query, download: '' }, label);
  const line = (target) => {
    const cmd = joinCommand(target, ctl.pub, broker);
    return h('div', { class: 'row cmdrow' }, h('div', { class: 'cmdbox mono' }, cmd), copyButton(cmd, 'Copied. Paste it in Terminal on that machine.'));
  };
  const needsProgram = () =>
    h('p', null, 'Client programs are made by the dashboard program on a computer. ', h('a', { href: 'https://github.com/antoniolox1721/reach/releases/latest', target: '_blank', rel: 'noopener noreferrer' }, 'Get the dashboard program'), ', open your dashboard there and choose "Add a machine". If that machine already runs reach and shows a code, choose "It shows a code" instead.');
  const codeInput = h('input', { id: 'code', class: 'mono', placeholder: 'XXXX-XXXX-XXXX', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false' });
  const all = [];
  const choice = (short, title, sub, ...body) => {
    const steps = h('div', { class: 'steps', hidden: true }, body);
    const button = h(
      'button',
      {
        class: 'choice',
        'aria-expanded': 'false',
        onclick: () => {
          const open = button.getAttribute('aria-expanded') !== 'true';
          for (const [b, s] of all) {
            b.setAttribute('aria-expanded', 'false');
            s.hidden = true;
          }
          button.setAttribute('aria-expanded', String(open));
          steps.hidden = !open;
          if (open) steps.querySelector('input')?.focus();
        },
      },
      h('span', { class: 'os', 'aria-hidden': 'true' }, short),
      h('span', { class: 'grow' }, h('b', null, title), h('span', { class: 'dim' }, sub))
    );
    all.push([button, steps]);
    return [button, steps];
  };
  view.replaceChildren(
    h(
      'div',
      { class: 'pad' },
      h('p', null, 'What do you want to add?'),
      h(
        'div',
        { class: 'choices' },
        local &&
          local.enrolled !== ctl.pub &&
          choice(
            'PC',
            `This computer (${local.name})`,
            'One click',
            h('p', null, 'This computer is on your dashboard while the dashboard program is open.'),
            h(
              'button',
              {
                class: 'primary',
                onclick: async () => {
                  try {
                    await api('enroll', { p: ctl.pub, b: broker });
                    await refreshLocal();
                    toast(`Added this computer ("${local.name}").`);
                    history.back();
                  } catch (e) {
                    fail(e);
                  }
                },
              },
              'Add this computer'
            )
          ),
        choice(
          'Win',
          'A Windows PC',
          'Download one program and run it there',
          local
            ? h(
                'ol',
                null,
                h('li', null, h('p', null, 'Download the client program.'), download('windows-x64', 'Download for Windows')),
                h('li', null, 'Copy it to the other PC, for example on a USB stick or through a cloud folder.'),
                h('li', null, 'Double-click it there. The PC appears on this dashboard by itself, and again every time it starts.')
              )
            : needsProgram(),
          local && h('p', { class: 'small dim' }, 'The client program can only put its PC on this dashboard. It cannot open the dashboard or control anything. From then on it keeps itself up to date.')
        ),
        choice(
          'Mac',
          'A Mac',
          'Paste one line in Terminal',
          h(
            'ol',
            null,
            h('li', null, 'On the Mac, open Terminal: press Command and Space, type Terminal, press Return.'),
            h('li', null, h('p', null, 'Paste this line there and press Return.'), line('macos-arm64')),
            h('li', null, 'The Mac appears on this dashboard by itself, and again every time it starts. Terminal then shows one more step that stops the Mac from asking for permission on its screen later.')
          ),
          h('p', { class: 'small dim' }, 'For Macs with Apple silicon (M1 or newer).')
        ),
        choice(
          'Lin',
          'A Linux machine',
          'Paste one line in a terminal',
          h('ol', null, h('li', null, h('p', null, 'Open a terminal on that machine, paste this line and press Enter.'), line('linux-x64')), h('li', null, 'The machine appears on this dashboard by itself, and again every time it starts.')),
          h('p', { class: 'small' }, 'On an ARM machine such as a Raspberry Pi, use this line instead:'),
          line('linux-arm64'),
          local && h('p', { class: 'small' }, 'Or download a client program to copy over and run: '),
          local && h('div', { class: 'row wrap' }, h('a', { class: 'button', href: '/api/client?target=linux-x64&' + query, download: '' }, 'Linux'), h('a', { class: 'button', href: '/api/client?target=linux-arm64&' + query, download: '' }, 'Linux (ARM)'))
        ),
        choice(
          '123',
          'It shows a code',
          'A phone, or a machine where you ran "reach pair"',
          h(
            'form',
            {
              onsubmit: (e) => {
                e.preventDefault();
                addMachine(codeInput.value);
              },
            },
            h('label', { for: 'code' }, 'The code on that machine'),
            h('div', { class: 'row' }, codeInput, h('button', { class: 'primary', type: 'submit' }, 'Add'))
          )
        ),
        choice(
          'QR',
          'Open this dashboard on my phone',
          'Scan a code with the phone',
          h('p', null, 'The code contains your dashboard key. Do not let anyone else see or photograph it.'),
          h('button', { onclick: showPhoneLink }, 'Show the code')
        )
      )
    )
  );
}

function showPhoneLink() {
  const link = PAGES + '#' + new URLSearchParams({ k: secret.key, ...(secret.broker ? { b: secret.broker } : {}) });
  const before = document.activeElement;
  const close = () => {
    overlay.remove();
    before?.focus?.();
  };
  const done = h('button', { class: 'primary', onclick: close }, 'Done');
  const overlay = h(
    'div',
    { class: 'overlay', onclick: (e) => e.target === overlay && close(), onkeydown: (e) => e.key === 'Escape' && close() },
    h('div', { class: 'sheet center', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Scan with your phone' }, h('h2', null, 'Scan with your phone'), qrCanvas(link), h('p', { class: 'small' }, 'Your phone opens the dashboard and asks you to choose a password for it. This code is your dashboard key: close this when you are done.'), done)
  );
  document.body.append(overlay);
  done.focus();
}

async function openMachine(m) {
  try {
    if (!m.online) return toast(`${m.name} is offline. It comes back by itself when it is switched on and connected.`, true);
    const seen = seenMachines();
    const info = await ctl.info(m.id);
    autoUpdate(m, info).catch(() => {});
    localStorage.setItem('reach.seen', JSON.stringify([...seen.add(m.id)]));
    current = { id: m.id, name: m.name, info, tab: 'files', files: { path: info.home }, term: newTerm(info.home) };
    history.pushState({ machine: m.id }, '');
    showMachine();
  } catch (e) {
    fail(e);
  }
}

// The newest release, asked once per visit.
let latest;
const latestRelease = () =>
  (latest ??= fetch('https://api.github.com/repos/antoniolox1721/reach/releases/latest', { headers: { accept: 'application/vnd.github+json' } })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => /^v(\d+\.\d+\.\d+)$/.exec(j?.tag_name || '')?.[1] || null)
    .catch(() => null));

// Opening a machine that is behind the newest release brings it up to date, once per visit. Newer clients do
// it themselves when asked; older ones on a Mac or Linux are sent the install line through their terminal.
async function autoUpdate(m, info, force = false) {
  const version = await latestRelease();
  if (!version || !info.version || !newer(version, info.version)) return;
  const key = `reach.updated.${m.id}.${version}`;
  try {
    if (!force && sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
  } catch {}
  if (!newer('0.4.0', info.version)) {
    await ctl.call(m.id, 'update');
    return toast(`${m.name} is updating itself to version ${version}.`), true;
  }
  const target = targetOf(info);
  if (!target) return toast(`${m.name} runs an older version (${info.version}). Run the new client program on it once; from then on it updates by itself.`), true;
  await ctl.call(m.id, 'exec', { cmd: updateCommand(target, ctl.pub, secret.broker || ''), cwd: info.home });
  toast(`Updating ${m.name} to version ${version}. It comes back in a moment.`);
  return true;
}

function closeMachine() {
  current?.term.unwatch?.();
  current?.stopWatch?.();
  current = null;
  showMachines();
}

function showMachine() {
  current.stopWatch?.();
  screen = 'machine';
  setHeader(current.name, true);
  const body = h('div', { class: 'tab' });
  const tabs = ['files', 'terminal', 'scripts', 'watch'].map((t) =>
    h(
      'button',
      {
        role: 'tab',
        'aria-selected': String(current.tab === t),
        onclick: () => {
          current.tab = t;
          showMachine();
        },
      },
      t[0].toUpperCase() + t.slice(1)
    )
  );
  const notice =
    current.info.fda === false &&
    h('div', { class: 'notice small' }, 'This Mac asks on its own screen before reach may open Desktop, Documents, Downloads or external disks, and waits there for an answer. To stop that for good, once at the Mac: System Settings › Privacy & Security › Full Disk Access › add ', h('code', null, '~/.reach/bin/reach'), ', then restart the Mac.');
  view.replaceChildren(h('div', { class: 'tabs', role: 'tablist' }, tabs), notice || '', body);
  ({ files: renderFiles, terminal: renderTerminal, scripts: renderScripts, watch: renderWatch })[current.tab](body);
}

const call = (op, a, body, opts) => ctl.call(current.id, op, a, body, opts);
const joinPath = (dir, name) => (dir.endsWith(current.info.sep) ? dir : dir + current.info.sep) + name;

// ---------- files ----------

async function renderFiles(body) {
  const me = current;
  const f = me.files;
  const pathInput = h('input', { class: 'mono', value: f.path, 'aria-label': 'Folder path', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'list' }, h('div', { class: 'empty' }, 'Loading…'));
  const go = (p) => {
    f.path = p;
    if (current === me && me.tab === 'files') showMachine();
  };
  const picker = h('input', { type: 'file', multiple: true, hidden: true, onchange: () => uploadFiles([...picker.files], f, () => go(f.path)) });
  body.append(
    h(
      'form',
      {
        class: 'bar',
        onsubmit: (e) => {
          e.preventDefault();
          go(pathInput.value);
        },
      },
      pathInput,
      h('button', { type: 'submit' }, 'Go')
    ),
    h(
      'div',
      { class: 'bar wrap' },
      h('button', { onclick: () => f.parent && go(f.parent) }, '↑ Up'),
      h('button', { onclick: () => go(me.info.home) }, 'Home'),
      me.info.roots.map((r) => h('button', { onclick: () => go(r) }, r)),
      h('button', { onclick: () => picker.click() }, 'Upload'),
      h(
        'button',
        {
          onclick: async () => {
            const name = prompt('New folder name');
            if (!name) return;
            await call('mkdir', { path: joinPath(f.path, name) }).catch(fail);
            go(f.path);
          },
        },
        'New folder'
      ),
      picker
    ),
    list
  );
  try {
    const { r } = await call('ls', { path: f.path });
    if (current !== me) return;
    f.path = r.path;
    f.parent = r.parent;
    f.names = new Set(r.entries.map((e) => e.n));
    pathInput.value = r.path;
    r.entries.sort((a, b) => b.d - a.d || a.n.localeCompare(b.n, undefined, { numeric: true, sensitivity: 'base' }));
    const rows = r.entries.map((e) =>
      h(
        'div',
        { class: 'entry' + (e.d ? ' dir' : '') },
        h(
          'button',
          { class: 'open', onclick: () => (e.d ? go(joinPath(r.path, e.n)) : fileSheet(e, r.path, go)) },
          h('span', { class: 'glyph', 'aria-hidden': 'true' }, e.d ? '▸' : '·'),
          h('span', { class: 'grow' }, h('span', { class: 'n' }, e.n), h('span', { class: 'meta' }, (e.d ? 'folder' : fmtSize(e.s)) + (e.m ? ' · ' + fmtDate(e.m) : '')))
        ),
        h(
          'button',
          {
            class: 'icon',
            'aria-label': 'Actions for ' + e.n,
            onclick: (ev) => {
              ev.stopPropagation();
              fileSheet(e, r.path, go);
            },
          },
          '⋯'
        )
      )
    );
    if (r.truncated) rows.push(h('div', { class: 'empty' }, 'Only the first 5000 entries are shown.'));
    list.replaceChildren(...(rows.length ? rows : [h('div', { class: 'empty' }, 'This folder is empty.')]));
  } catch (e) {
    list.replaceChildren(h('div', { class: 'empty' }, e.message));
  }
}

function sheet(title, actions) {
  const before = document.activeElement;
  const close = () => {
    overlay.remove();
    before?.focus?.();
  };
  const overlay = h(
    'div',
    { class: 'overlay', onclick: (e) => e.target === overlay && close(), onkeydown: (e) => e.key === 'Escape' && close() },
    h(
      'div',
      { class: 'sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('h2', null, title),
      actions.filter(Boolean).map(([label, fn, cls]) =>
        h(
          'button',
          {
            class: cls || '',
            onclick: () => {
              close();
              Promise.resolve(fn()).catch(fail);
            },
          },
          label
        )
      ),
      h('button', { class: 'ghost', onclick: close }, 'Cancel')
    )
  );
  document.body.append(overlay);
  overlay.querySelector('button')?.focus();
}

function fileSheet(e, dir, go) {
  const full = joinPath(dir, e.n);
  const refresh = () => go(dir);
  sheet(e.n, [
    !e.d && ['Open', () => openFile(e, full, refresh)],
    !e.d && ['Download to this device', () => downloadFile(e, full)],
    e.d && ['Download as zip', () => downloadFolder(e, full)],
    e.d && [
      'Open terminal here',
      () => {
        current.term.cwd = full;
        current.tab = 'terminal';
        showMachine();
      },
    ],
    [
      'Rename',
      async () => {
        const name = prompt('New name', e.n);
        if (!name || name === e.n) return;
        await call('mv', { from: full, to: joinPath(dir, name) });
        refresh();
      },
    ],
    [
      'Delete',
      async () => {
        if (!confirm(`Delete "${e.n}"${e.d ? ' and everything inside it' : ''}? This cannot be undone.`)) return;
        await call('rm', { path: full }, null, { timeout: 120000 });
        refresh();
      },
      'danger',
    ],
  ]);
}

function transfer(label) {
  const fill = h('div', { class: 'fill' });
  const text = h('span', { class: 'grow small' }, label);
  const ac = new AbortController();
  const el = h('div', { class: 'xfer' }, h('div', { class: 'row' }, text, h('button', { class: 'ghost small', onclick: () => ac.abort() }, 'Cancel')), h('div', { class: 'track' }, fill));
  $('#transfers').append(el);
  return {
    signal: ac.signal,
    progress: (done, total) => {
      fill.style.width = (total ? (done / total) * 100 : 100) + '%';
      text.textContent = `${label} · ${fmtSize(done)} / ${fmtSize(total)}`;
    },
    end: () => el.remove(),
  };
}

async function fetchFile(agent, e, full) {
  const t = transfer('↓ ' + e.n);
  const parts = [];
  try {
    await ctl.download(agent, full, { onChunk: (c) => parts.push(c.slice()), onProgress: t.progress, signal: t.signal });
    return parts;
  } finally {
    t.end();
  }
}

async function downloadFile(e, full) {
  if (e.s > 500 * 1024 * 1024 && !confirm(`${e.n} is ${fmtSize(e.s)}. The browser holds the whole file in memory while downloading. Continue?`)) return;
  const parts = await fetchFile(current.id, e, full);
  const url = URL.createObjectURL(new Blob(parts));
  const a = h('a', { href: url, download: e.n });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

// ---------- whole folders, as a zip built here in the browser ----------

const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ZIP_FILES = 20000;
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (crc, bytes) => {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc;
};

// A name as it may appear inside a zip: never a path of its own. Names come from the remote machine, and a
// Mac or Linux file may legally be called "..\\..\\x", which Windows would unpack outside the folder.
const zipName = (name) => {
  const clean = String(name).replace(/[\\/:\u0000-\u001f]/g, '_');
  return clean === '.' || clean === '..' || !clean ? '_' + clean : clean;
};

// Lists everything under a folder. Returns files and (so that empty ones survive) folders, with zip-style paths.
async function walkFolder(agent, root, rootName, signal) {
  const sep = current.info.sep;
  const join = (dir, name) => (dir.endsWith(sep) ? dir : dir + sep) + name;
  const files = [];
  const dirs = [];
  const unreadable = [];
  let bytes = 0;
  const todo = [{ path: root, rel: zipName(rootName) + '/', depth: 0 }];
  while (todo.length) {
    if (signal.aborted) throw new Error('Cancelled.');
    const dir = todo.pop();
    dirs.push(dir.rel);
    let listing;
    try {
      listing = (await ctl.call(agent, 'ls', { path: dir.path })).r;
    } catch {
      unreadable.push(dir.rel);
      continue;
    }
    if (listing.truncated) throw new Error(`"${dir.rel}" holds more than 5000 entries, which is too many to download this way.`);
    for (const e of listing.entries) {
      if (e.d) {
        if (dir.depth < 40) todo.push({ path: join(listing.path, e.n), rel: dir.rel + zipName(e.n) + '/', depth: dir.depth + 1 });
      } else {
        files.push({ path: join(listing.path, e.n), rel: dir.rel + zipName(e.n), size: e.s, mtime: e.m });
        bytes += e.s;
      }
    }
    if (files.length > MAX_ZIP_FILES) throw new Error(`That folder holds more than ${MAX_ZIP_FILES} files, which is too many to download this way.`);
    if (bytes > MAX_ZIP_BYTES) throw new Error('That folder is larger than 2 GB, which is too much to download through the browser.');
  }
  return { files, dirs, unreadable, bytes };
}

async function downloadFolder(e, full) {
  const agent = current.id;
  const t = transfer('↓ ' + e.n + '.zip');
  try {
    const tree = await walkFolder(agent, full, e.n, t.signal);
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    let done = 0;
    // One zip entry, stored without compression. Writes the local header and remembers the central-directory record.
    const add = (name, data, crc, size, mtime) => {
      const nameBytes = enc.encode(name);
      const d = new Date(mtime || Date.now());
      const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
      const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
      const head = new DataView(new ArrayBuffer(30));
      head.setUint32(0, 0x04034b50, true);
      head.setUint16(4, 20, true);
      head.setUint16(6, 0x0800, true);
      head.setUint16(10, time, true);
      head.setUint16(12, date, true);
      head.setUint32(14, crc, true);
      head.setUint32(18, size, true);
      head.setUint32(22, size, true);
      head.setUint16(26, nameBytes.length, true);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(12, time, true);
      cen.setUint16(14, date, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, size, true);
      cen.setUint32(24, size, true);
      cen.setUint16(28, nameBytes.length, true);
      cen.setUint32(38, name.endsWith('/') ? 0x10 : 0, true);
      cen.setUint32(42, offset, true);
      central.push(cen.buffer, nameBytes);
      parts.push(head.buffer, nameBytes, ...data);
      offset += 30 + nameBytes.length + size;
    };
    for (const dir of tree.dirs) add(dir, [], 0, 0, 0);
    for (const f of tree.files) {
      const chunks = [];
      let crc = 0xffffffff;
      let size = 0;
      const before = done;
      try {
        await ctl.download(agent, f.path, {
          signal: t.signal,
          onChunk: (c) => {
            chunks.push(c.slice());
            crc = crc32(crc, c);
            size += c.length;
            done = before + size;
            t.progress(done, Math.max(tree.bytes, done));
          },
        });
      } catch (err) {
        if (err.code === 'ABORT') throw err;
        tree.unreadable.push(f.rel);
        done = before;
        continue;
      }
      if (offset + size > MAX_ZIP_BYTES) throw new Error('That folder grew past 2 GB while downloading.');
      add(f.rel, chunks, (crc ^ 0xffffffff) >>> 0, size, f.mtime);
    }
    const count = central.length / 2;
    const centralSize = central.reduce((n, b) => n + b.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, count, true);
    end.setUint16(10, count, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    const url = URL.createObjectURL(new Blob([...parts, ...central, end.buffer], { type: 'application/zip' }));
    const a = h('a', { href: url, download: e.n + '.zip' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    if (tree.unreadable.length) toast(`Downloaded, but ${tree.unreadable.length} item(s) could not be read and were left out, e.g. ${tree.unreadable[0]}`, true);
    else toast(`Downloaded ${e.n}.zip (${tree.files.length} files).`);
  } finally {
    t.end();
  }
}

async function openFile(e, full, refresh) {
  if (e.s > MAX_OPEN) return toast(`${e.n} is too large to open here (${fmtSize(e.s)}). Download it instead.`, true);
  const agent = current.id;
  const parts = await fetchFile(agent, e, full);
  const blob = new Blob(parts);
  let content;
  if (IMAGE.test(e.n)) {
    const url = URL.createObjectURL(blob);
    content = h('div', { class: 'imgwrap' }, h('img', { src: url, alt: e.n }));
  } else {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(await blob.arrayBuffer());
    } catch {
      return toast(`${e.n} is not a text file. Download it instead.`, true);
    }
    content = h('textarea', { spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
    content.value = text;
  }
  const before = document.activeElement;
  const close = () => {
    full_.remove();
    before?.focus?.();
  };
  const save = h(
    'button',
    {
      class: 'primary',
      hidden: content.tagName !== 'TEXTAREA',
      onclick: async () => {
        save.disabled = true;
        try {
          const data = te.encode(content.value);
          await ctl.upload(agent, full, { size: data.length, read: async (off, len) => data.subarray(off, off + len) });
          toast('Saved ' + e.n);
          refresh();
        } catch (err) {
          fail(err);
        }
        save.disabled = false;
      },
    },
    'Save'
  );
  const closeButton = h('button', { onclick: close }, 'Close');
  const full_ = h('div', { class: 'full', role: 'dialog', 'aria-modal': 'true', 'aria-label': e.n, onkeydown: (ev) => ev.key === 'Escape' && content.tagName !== 'TEXTAREA' && close() }, h('header', null, h('h1', null, e.n), save, closeButton), content);
  document.body.append(full_);
  closeButton.focus();
}

async function uploadFiles(files, f, refresh) {
  const agent = current.id;
  for (const file of files) {
    if (f.names?.has(file.name) && !confirm(`"${file.name}" already exists here. Replace it?`)) continue;
    const t = transfer('↑ ' + file.name);
    try {
      await ctl.upload(agent, joinPath(f.path, file.name), { size: file.size, read: async (off, len) => new Uint8Array(await file.slice(off, off + len).arrayBuffer()) }, { onProgress: t.progress, signal: t.signal });
      toast('Uploaded ' + file.name);
    } catch (e) {
      fail(e);
    } finally {
      t.end();
    }
  }
  refresh();
}

// ---------- terminal ----------

function newTerm(cwd) {
  return { cwd, log: h('pre', { class: 'term' }), job: null, pty: false, busy: Promise.resolve(), unwatch: null, next: 0, decoder: null, chars: 0, history: [], hpos: 0, onchange: null };
}

function termWrite(t, text, cls) {
  if (!text) return;
  const stick = t.log.scrollHeight - t.log.scrollTop - t.log.clientHeight < 60;
  t.log.append(cls ? h('span', { class: cls }, text) : document.createTextNode(text));
  t.chars += text.length;
  while (t.chars > MAX_TERM && t.log.firstChild) {
    t.chars -= t.log.firstChild.textContent.length;
    t.log.firstChild.remove();
  }
  if (stick) t.log.scrollTop = t.log.scrollHeight;
}

const cleanOutput = (s) =>
  s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[^\n]*\r/g, '');

// Follows a job's output. Offsets make it safe to combine the live stream with a catch-up 'tail'.
async function attach(t, agent, job, from, pty = false) {
  t.unwatch?.();
  t.job = job;
  t.pty = pty;
  t.next = from;
  t.decoder = new TextDecoder();
  let exited = false;
  const feed = (off, body) => {
    if (off > t.next) {
      termWrite(t, '\n[… some output skipped …]\n', 'note');
      t.next = off;
    }
    const skip = t.next - off;
    if (skip >= body.length) return;
    t.next = off + body.length;
    termWrite(t, cleanOutput(t.decoder.decode(body.subarray(skip), { stream: true })));
  };
  const exit = (code) => {
    if (exited) return;
    exited = true;
    termWrite(t, `\n[finished, exit code ${code}]\n`, 'note');
    if (t.job === job) {
      t.job = null;
      t.unwatch?.();
      t.unwatch = null;
    }
    t.onchange?.();
  };
  t.unwatch = ctl.watchJob(agent, job, (hd, body) => (hd.y === 'out' ? feed(hd.off, body) : exit(hd.code)));
  t.onchange?.();
  try {
    const { r, body } = await ctl.call(agent, 'tail', { job });
    if (from === null) t.next = r.from;
    feed(Math.max(r.from, t.next), body.subarray(Math.max(0, t.next - r.from)));
    if (!r.running) exit(r.code);
  } catch (e) {
    fail(e);
  }
}

async function runCommand(t, cmd) {
  const agent = current.id;
  cmd = cmd.trim();
  if (!cmd) return;
  if (t.history[t.history.length - 1] !== cmd) t.history.push(cmd);
  t.hpos = t.history.length;
  termWrite(t, `\n${t.cwd} $ ${cmd}\n`, 'prompt');
  t.log.scrollTop = t.log.scrollHeight;
  const cd = /^cd(?:\s+(.*))?$/.exec(cmd);
  try {
    if (cmd === 'clear' || cmd === 'cls') {
      t.log.replaceChildren();
      t.chars = 0;
    } else if (cd) {
      const target = (cd[1] || '~').replace(/^(["'])(.*)\1$/, '$2');
      t.cwd = (await ctl.call(agent, 'resolve', { cwd: t.cwd, path: target })).r.path;
      t.onchange?.();
    } else {
      const { r } = await ctl.call(agent, 'exec', { cmd, cwd: t.cwd });
      await attach(t, agent, r.job, 0, !!r.pty);
    }
  } catch (e) {
    termWrite(t, e.message + '\n', 'note');
  }
}

function renderTerminal(body) {
  const me = current;
  const t = me.term;
  const chips = h('div', { class: 'bar' });
  const cwd = h('div', { class: 'cwd' });
  const input = h('input', { 'aria-label': 'Command', autocapitalize: 'off', autocomplete: 'off', autocorrect: 'off', spellcheck: 'false', enterkeyhint: 'send' });
  const send = h('button', { class: 'primary', type: 'submit' });
  const stop = h('button', { class: 'danger', type: 'button', onclick: () => t.job && call('kill', { job: t.job }).catch(fail) }, 'Stop');
  // Only a program running in a real terminal understands Ctrl+C; it interrupts what runs inside without ending the session.
  const prev = h('button', { type: 'button', 'aria-label': 'Previous command', onclick: () => recall(-1) }, '↑');
  const ctrlC = h('button', { type: 'button', title: 'Interrupt (Ctrl+C)', onclick: () => t.job && call('stdin', { job: t.job }, te.encode('\x03')).catch(fail) }, '^C');
  const recall = (d) => {
    if (!t.history.length) return;
    t.hpos = Math.max(0, Math.min(t.history.length, t.hpos + d));
    input.value = t.history[t.hpos] || '';
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      recall(e.key === 'ArrowUp' ? -1 : 1);
    }
  });

  const loadJobs = async () => {
    try {
      const { r } = await call('jobs');
      if (current !== me) return;
      const items = r
        .slice(-8)
        .reverse()
        .map((j) =>
          h(
            'button',
            {
              class: 'chip' + (j.running ? ' running' : ''),
              title: j.cmd,
              onclick: () => {
                t.log.replaceChildren();
                t.chars = 0;
                termWrite(t, `${j.cwd} $ ${j.cmd}\n`, 'prompt');
                attach(t, me.id, j.job, null, !!j.pty);
              },
            },
            (j.running ? '● ' : '') + j.cmd
          )
        );
      chips.replaceChildren(h('span', { class: 'dim small' }, 'Jobs'), ...(items.length ? items : [h('span', { class: 'dim small' }, 'none yet')]));
    } catch {}
  };
  t.onchange = () => {
    cwd.textContent = t.job ? 'Running. Type to send input to the program.' : t.cwd;
    send.textContent = t.job ? 'Send' : 'Run';
    stop.hidden = !t.job;
    ctrlC.hidden = !t.job || !t.pty;
    prev.hidden = !!t.job;
    input.placeholder = t.job ? 'input for the running program' : 'command';
    if (current === me && me.tab === 'terminal') loadJobs();
  };

  body.append(
    chips,
    t.log,
    cwd,
    h(
      'form',
      {
        class: 'inputrow',
        onsubmit: (e) => {
          e.preventDefault();
          const v = input.value;
          input.value = '';
          // Wait until the machine has confirmed the previous line: what is typed meanwhile may be input for
          // the program that is just starting, not a new command.
          t.busy = t.busy
            .then(() => {
              if (!t.job) return runCommand(t, v);
              // A real terminal shows what is typed by itself (and hides passwords).
              if (!t.pty) termWrite(t, v + '\n', 'prompt');
              return ctl.call(me.id, 'stdin', { job: t.job }, te.encode(v + '\n'));
            })
            .catch(fail);
        },
      },
      prev,
      input,
      ctrlC,
      stop,
      send
    )
  );
  t.onchange();
  t.log.scrollTop = t.log.scrollHeight;
}

// ---------- watch: live screen or camera, as a stream of JPEG frames ----------

function renderWatch(body) {
  const me = current;
  const img = h('img', { class: 'live', alt: '' });
  const note = h('div', { class: 'empty' }, 'Pick what to watch. It needs ffmpeg on that machine, and its screen or camera is shown here while this tab stays open.');
  let url;
  let live = null; // { id, done, timer } of the running stream
  const stop = (msg) => {
    me.stopWatch = null;
    if (live) {
      clearInterval(live.timer);
      call('cancel', { x: live.id }).catch(() => {});
      live.done();
      live = null;
    }
    if (msg) {
      img.removeAttribute('src');
      note.textContent = msg;
    }
  };
  const start = async (src) => {
    stop();
    const mine = (me.stopWatch = () => stop());
    note.textContent = 'Starting…';
    try {
      const res = await call('watch', { src }, null, {
        keep: true,
        timeout: 180000,
        onEv: (ev, frame) => {
          if (ev.end) return void (note.textContent = ev.end);
          note.textContent = '';
          const next = URL.createObjectURL(new Blob([frame], { type: 'image/jpeg' }));
          img.src = next;
          if (url) URL.revokeObjectURL(url);
          url = next;
        },
      });
      // Left the tab, or picked the other source, while it was starting.
      if (me.stopWatch !== mine) return void (call('cancel', { x: res.id }).catch(() => {}), res.done());
      live = { id: res.id, done: res.done, timer: setInterval(() => call('ack', { x: res.id }).catch(() => {}), 4000) };
    } catch (e) {
      if (me.stopWatch === mine) note.textContent = e.message;
    }
  };
  // Watching lives in the client program, so a machine that has not updated yet cannot do it.
  const old = !me.info.version || newer('0.5.0', me.info.version);
  if (old) note.textContent = `This machine runs an older version (${me.info.version || 'unknown'}) that cannot be watched. Update it, then open the machine again.`;
  body.append(
    h('div', { class: 'bar' }, h('button', { disabled: old, onclick: () => start('screen') }, 'Screen'), h('button', { disabled: old, onclick: () => start('camera') }, 'Camera'), h('button', { class: 'ghost', onclick: () => stop('Stopped.') }, 'Stop'), old && h('button', { class: 'primary', onclick: () => autoUpdate(me, me.info, true).then((r) => r || toast('No newer release is published yet.'), fail) }, 'Update now')),
    h('div', { class: 'list' }, note, img)
  );
}

// ---------- scripts ----------

async function renderScripts(body) {
  const me = current;
  const wrap = h('div', { class: 'pad' }, h('div', { class: 'empty' }, 'Loading…'));
  body.append(h('div', { class: 'list' }, wrap));
  let scripts;
  try {
    scripts = (await call('scripts.get')).r;
  } catch (e) {
    return wrap.replaceChildren(h('div', { class: 'empty' }, e.message));
  }
  if (current !== me) return;
  const save = async () => {
    await call('scripts.set', { scripts }).catch(fail);
    draw();
  };
  const edit = (i) => {
    const s = scripts[i] || { name: '', cmd: '', cwd: me.files.path };
    const name = h('input', { value: s.name, placeholder: 'e.g. Render video' });
    const cmd = h('textarea', { rows: '3', class: 'mono', spellcheck: 'false', autocapitalize: 'off', placeholder: 'e.g. python render.py --quality high' });
    cmd.value = s.cmd;
    const cwd = h('input', { class: 'mono', value: s.cwd, autocapitalize: 'off', spellcheck: 'false' });
    wrap.replaceChildren(
      h(
        'form',
        {
          class: 'card',
          onsubmit: (e) => {
            e.preventDefault();
            if (!name.value.trim() || !cmd.value.trim()) return toast('Give the script a name and a command.', true);
            const item = { name: name.value.trim(), cmd: cmd.value, cwd: cwd.value.trim() };
            if (i < scripts.length) scripts[i] = item;
            else scripts.push(item);
            save();
          },
        },
        h('label', null, 'Name'),
        name,
        h('label', null, 'Command'),
        cmd,
        h('label', null, 'Run in folder'),
        cwd,
        h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, 'Save'), h('button', { type: 'button', onclick: draw }, 'Cancel'))
      )
    );
    name.focus();
  };
  const draw = () => {
    wrap.replaceChildren(
      ...scripts.map((s, i) =>
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'name' }, s.name),
          h('div', { class: 'mono dim' }, s.cmd),
          s.cwd && h('div', { class: 'small dim' }, 'in ' + s.cwd),
          h(
            'div',
            { class: 'row wrap' },
            h(
              'button',
              {
                class: 'primary',
                onclick: () => {
                  if (me.term.job) return toast('Something is still running in the terminal. Stop it first.', true);
                  if (s.cwd) me.term.cwd = s.cwd;
                  me.tab = 'terminal';
                  showMachine();
                  me.term.busy = me.term.busy.then(() => runCommand(me.term, s.cmd));
                },
              },
              '▶ Run'
            ),
            h('button', { onclick: () => edit(i) }, 'Edit'),
            h(
              'button',
              {
                class: 'danger',
                onclick: () => {
                  if (!confirm(`Delete the script "${s.name}"?`)) return;
                  scripts.splice(i, 1);
                  save();
                },
              },
              'Delete'
            )
          )
        )
      ),
      scripts.length ? '' : h('div', { class: 'empty' }, 'Save the commands you run often, then start them here with one tap.'),
      h('button', { onclick: () => edit(scripts.length) }, '+ Add a script')
    );
  };
  draw();
}

// ---------- boot ----------

async function boot() {
  if (!window.isSecureContext || !crypto.subtle) {
    view.replaceChildren(h('div', { class: 'pad' }, h('div', { class: 'card' }, 'This page needs HTTPS (or http://127.0.0.1) to do encryption.')));
    return;
  }
  let fromLink = null;
  try {
    const params = new URLSearchParams(location.hash.slice(1));
    const pair = params.get('pair');
    claimToken = params.get('claim') || '';
    if (pair) pendingPair = normalizePairCode(pair);
    else if (location.hash.length > 1 && !claimToken) fromLink = parseLink(location.hash);
  } catch (e) {
    toast('The link is not valid: ' + e.message, true);
  }
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  await refreshLocal();
  if (fromLink?.secret) showSetup('import', fromLink);
  else if (local?.pending && claimToken) showSetup('claim');
  else if (local?.pending) view.replaceChildren(h('div', { class: 'pad' }, h('div', { class: 'card' }, 'Your dashboard is prepared but not set up yet. To finish, open it from the reach program: start the dashboard program again, or click the reach icon next to the clock.')));
  else if (localStorage.getItem(VAULT)) session.get()?.key ? connect(session.get()).catch(showUnlock) : showUnlock();
  else {
    if (pendingPair) toast('Open your dashboard on this device first, then scan the code again.', true);
    pendingPair = null;
    showSetup();
  }
}

boot();
