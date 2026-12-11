// Run with Node 22+ after building DevDock. See README.md in this directory.
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile, copyFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';

const root = fileURLToPath(new URL('../../', import.meta.url));
const tmp = await mkdtemp('/private/tmp/devdock-hero-');
const home = join(tmp, 'demo');
const env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home, USER: 'demo', LOGNAME: 'demo' };
const children = [];
let socket;

// Use the endpoints announced by our own children. Never reuse a running app or Chrome profile.
async function start(exe, args, options, stream, match) {
  const child = spawn(exe, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], ...options });
  children.push(child);
  const lines = createInterface({ input: child[stream] });
  const other = stream === 'stdout' ? child.stderr : child.stdout;
  other.on('data', chunk => process.stderr.write(String(chunk).replace(/\/__auth\/\S+/g, '/__auth/[redacted]')));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Timed out starting ' + exe)), 20000);
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', (code, signal) => { clearTimeout(timer); reject(Error(exe + ' exited: ' + (signal || code))); });
    lines.on('line', line => {
      const found = line.match(match);
      if (found) { clearTimeout(timer); resolve(found[1]); }
    });
  });
}

async function connect(url) {
  socket = new WebSocket(url);
  await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
  let id = 0;
  const pending = new Map();
  socket.onmessage = ({ data }) => {
    const reply = JSON.parse(data);
    pending.get(reply.id)?.(reply);
  };
  return (method, params = {}) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { pending.delete(key); reject(Error(method + ' timed out')); }, 10000);
    pending.set(key, reply => {
      pending.delete(key);
      clearTimeout(timer);
      if (reply.error) reject(Error(method + ': ' + reply.error.message));
      else resolve(reply.result);
    });
    socket.send(JSON.stringify({ id: key, method, params }));
  });
}

async function capture(cdp) {
  const js = async expression => {
    const reply = await cdp('Runtime.evaluate', { expression, returnByValue: true });
    if (reply.exceptionDetails) throw Error(reply.exceptionDetails.exception?.description || expression);
    return reply.result.value;
  };
  const element = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  async function visible(selector) {
    for (let i = 0; i < 100; i++) {
      if (await js(element(selector) + '?.getBoundingClientRect().height > 0')) return;
      await sleep(100);
    }
    throw Error('Missing visible element: ' + selector);
  }
  async function point(selector, click = false, modifiers = 0) {
    await visible(selector);
    const { x, y } = await js(`(() => {
      const el = ${element(selector)};
      el.scrollIntoView({ block: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    const mouse = (type, extra) => cdp('Input.dispatchMouseEvent', { type, x, y, modifiers, ...extra });
    await mouse('mouseMoved');
    if (click) {
      await mouse('mousePressed', { button: 'left', clickCount: 1 });
      await mouse('mouseReleased', { button: 'left', clickCount: 1 });
    }
  }
  const caption = title => js('document.getElementById("demo-caption").textContent = ' + JSON.stringify(title));
  let frame = 0;
  async function hold(count) {
    for (let i = 0; i < count; i++) {
      const startTime = Date.now();
      if (await js(String.raw`/\/Users\/(?!demo(?:\/|\b))|\/private\/tmp\/|\/__auth\//.test(document.body.innerText)`)) {
        throw Error('Unexpected path visible in capture');
      }
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' });
      await writeFile(join(tmp, String(frame++).padStart(3, '0') + '.png'), Buffer.from(data, 'base64'));
      await sleep(Math.max(0, 100 - (Date.now() - startTime)));
    }
  }
  const tab = key => '#tabs [data-tab="' + key + '"]';
  const row = '#tableBody tr[data-key="41388:3000"]';
  const session = '#sessionsView tr[data-key="tmux:storefront"]';
  const stop = '#homeView .hcard:has([data-key="41388:"]) .danger';
  await visible(tab('home'));
  await point(tab('home'), true);
  await visible(stop);
  await js(`(() => {
    const el = document.createElement('div');
    el.id = 'demo-caption';
    el.style.cssText = 'position:fixed;z-index:100000;left:50%;bottom:32px;transform:translateX(-50%);white-space:nowrap;padding:13px 24px;border-radius:14px;background:#172832;color:#fff;border:1px solid #72ccbe;box-shadow:0 5px 24px #0006;font:600 25px/1.25 system-ui;pointer-events:none';
    document.body.append(el);
  })()`);
  await caption('What started the server on port 3000?');
  await hold(22);
  await point(tab('servers'), true);
  await point('[data-g="session"]', true);
  await point('#searchInput', true);
  await caption('Search Ports for 3000');
  await hold(7);
  for (const text of '3000') {
    await cdp('Input.insertText', { text });
    await hold(3);
  }
  await visible(row + ' .agent-ico');
  await caption('Claude Code started storefront on feat/checkout');
  await point(row + ' .agent-ico');
  await hold(35);
  await copyFile(join(tmp, String(frame - 1).padStart(3, '0') + '.png'), join(tmp, 'still.png'));
  await caption('Open Sessions to find the owning terminal');
  await point(tab('sessions'));
  await hold(14);
  await point(tab('sessions'), true);
  await point(session + ' td:first-child', true, 4); // Command-click selects the session.
  await visible(session + '.is-selected');
  await js("document.getElementById('demo-caption').style.bottom = '100px'");
  await caption('The storefront tmux session owns port 3000');
  await hold(34);
  await point(tab('home'), true);
  await point(stop);
  await js("document.getElementById('demo-caption').style.bottom = '32px'");
  await caption('CPU running away? Stop the server from Home');
  await hold(34);
}

try {
  await mkdir(home);
  const port = randomInt(30000, 49000);
  const auth = await start(join(root, 'src-tauri/target/debug/devdock'), ['serve'], {
    env: { ...env, DEVDOCK_PORT: String(port), DEVDOCK_DEMO: '1', DEVDOCK_RES: root,
      DEVDOCK_DATA: tmp, DEVDOCK_SETTINGS: join(tmp, 'settings.json'), DEVDOCK_STORAGE_ROOT: home },
  }, 'stdout', /^DevDock: open (http:\/\/127\.0\.0\.1:\d+\/__auth\/\S+)$/);
  const browser = await start('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ['--headless=new', '--remote-debugging-port=0', '--disable-background-networking', '--no-first-run',
      '--no-default-browser-check', '--user-data-dir=' + join(tmp, 'chrome'), 'about:blank'],
    { env }, 'stderr', /DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/);
  const targets = await (await fetch('http://' + new URL(browser).host + '/json/list')).json();
  const cdp = await connect(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.navigate', { url: auth });
  await capture(cdp);
  const ffmpeg = args => execFileSync('/opt/homebrew/bin/ffmpeg', ['-v', 'error', '-y', ...args], { cwd: tmp });
  ffmpeg(['-framerate', '10', '-i', '%03d.png', '-filter_complex',
    'scale=1120:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=bayer:bayer_scale=3',
    '-loop', '0', 'demo.gif']);
  if ((await stat(join(tmp, 'demo.gif'))).size > 6000000) throw Error('GIF exceeds 6 MB');
  ffmpeg(['-i', 'still.png', '-vf', 'scale=1120:-1:flags=lanczos', '-frames:v', '1', 'demo.png']);
  for (const name of ['demo.png', 'demo.gif']) await copyFile(join(tmp, name), join(root, 'docs', name));
} finally {
  socket?.close();
  for (const child of children.reverse()) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  await rm(tmp, { recursive: true, force: true });
}
