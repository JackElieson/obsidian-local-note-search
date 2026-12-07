// Starts a separate, hidden copy of Obsidian and lets a test script run code inside it.
//
// Isolation, so the copy never touches the Obsidian you actually use:
//   - its own config directory (XDG_CONFIG_HOME and --user-data-dir point into dev/.run)
//   - its own X display (DISPLAY comes from run-tests.sh), so no window appears on screen
//   - no session D-Bus, so no wallet prompts or desktop integration
//   - the debugging connection is a private pipe between this script and that
//     process, not a network port
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function launch({ runDir }) {
  const env = {
    ...process.env,
    XDG_CONFIG_HOME: `${runDir}/config`,
    XDG_SESSION_TYPE: 'x11',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null',
  };
  delete env.WAYLAND_DISPLAY;
  const child = spawn('electron43', [
    '/usr/lib/obsidian/app.asar',
    `--user-data-dir=${runDir}/config/obsidian`,
    '--ozone-platform=x11', '--disable-gpu', '--password-store=basic',
    '--remote-debugging-pipe', '--no-first-run',
  ], { env, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });

  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  let exited = false;
  child.on('exit', () => { exited = true; });

  // DevTools protocol over the pipe: JSON messages separated by a zero byte.
  const [toApp, fromApp] = [child.stdio[3], child.stdio[4]];
  let nextId = 1;
  const waiting = new Map();
  let buffered = Buffer.alloc(0);
  fromApp.on('data', (data) => {
    buffered = Buffer.concat([buffered, data]);
    let end;
    while ((end = buffered.indexOf(0)) >= 0) {
      const message = JSON.parse(buffered.subarray(0, end).toString('utf8'));
      buffered = buffered.subarray(end + 1);
      const pending = waiting.get(message.id);
      if (!pending) continue;
      waiting.delete(message.id);
      if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
      else pending.resolve(message.result);
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject, method });
    toApp.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });

  let sessionId = null;
  async function attach(timeout = 60000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (exited) throw new Error(`Obsidian exited early.\n${log.slice(-2000)}`);
      const { targetInfos } = await send('Target.getTargets');
      const page = targetInfos.find((t) => t.type === 'page' && t.url.startsWith('app://obsidian.md/index'));
      if (page) {
        ({ sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true }));
        return page.url;
      }
      await sleep(300);
    }
    throw new Error(`No Obsidian window appeared.\n${log.slice(-2000)}`);
  }

  // Run an async function body inside Obsidian and return its (JSON) result.
  async function run(body) {
    const result = await send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`,
      awaitPromise: true, returnByValue: true, userGesture: true,
    }, sessionId);
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception;
      throw new Error(`in Obsidian: ${(detail && (detail.description || detail.value)) || result.exceptionDetails.text}`);
    }
    return result.result.value;
  }

  async function waitFor(body, what, timeout = 30000) {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      try { last = await run(body); if (last) return last; } catch (e) { last = e.message; }
      await sleep(250);
    }
    throw new Error(`Timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
  }

  // With clip ({ x, y, width, height, scale }) only that part of the window is captured.
  async function screenshot(file, clip) {
    const { data } = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip } : {}) }, sessionId);
    writeFileSync(file, Buffer.from(data, 'base64'));
  }

  async function close() {
    if (!exited) { try { await Promise.race([send('Browser.close'), sleep(3000)]); } catch (e) { /* going away */ } }
    for (let i = 0; i < 20 && !exited; i++) await sleep(250);
    if (!exited) child.kill('SIGKILL');
  }

  await attach();
  return { run, waitFor, screenshot, close, attach, log: () => log };
}
