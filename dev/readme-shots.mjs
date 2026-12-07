// Takes the pictures the README shows, from the dummy notes and a real Ollama.
//
//   MODEL=embeddinggemma SCRIPT=dev/readme-shots.mjs dev/run-tests.sh
//
// They are written to docs/. The answer in the last one comes from ANSWER_MODEL
// (default qwen3.8:27b).
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch } from './harness.mjs';

const { RUN_DIR, OLLAMA_URL, MODEL } = process.env;
if (!MODEL) { console.error('The pictures need a real Ollama. Set MODEL, for example MODEL=embeddinggemma.'); process.exit(2); }
const ANSWER_MODEL = process.env.ANSWER_MODEL || 'qwen3.8:27b';
const DOCS = join(dirname(dirname(fileURLToPath(import.meta.url))), 'docs');
const ID = 'local-note-search';
const P = `app.plugins.plugins['${ID}']`;
const VIEW = `const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;`;

mkdirSync(DOCS, { recursive: true });
const app = await launch({ runDir: RUN_DIR });

// The whole window, or only the panel down to the last row that is shown in full.
const shot = async (name, part = 'window', scale = 2) => {
  const box = await app.run(`${VIEW}
    for (const d of new Set([document, activeDocument])) d.querySelectorAll('.notice').forEach((n) => n.remove());
    if (${JSON.stringify(part)} === 'window') return { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight };
    const panel = view.containerEl.getBoundingClientRect();
    const parts = [...view.contentEl.querySelectorAll('.lns-result, .lns-answer, .lns-status')].filter((el) => el.getBoundingClientRect().height > 0);
    const bar = document.querySelector('.status-bar');
    const limit = Math.min(panel.bottom, bar ? bar.getBoundingClientRect().top : Infinity) - 14;
    const bottom = Math.max(...parts.map((el) => el.getBoundingClientRect().bottom).filter((y) => y <= limit)) + 14;
    return { x: Math.floor(panel.left), y: Math.floor(panel.top), width: Math.ceil(panel.width), height: Math.ceil(bottom - panel.top) };`);
  await app.screenshot(join(DOCS, `${name}.png`), { ...box, scale });
  console.log(`${name}.png  ${box.width} x ${box.height}, saved at ${scale} times that`);
};
const type = (text) => app.run(`${VIEW}
  view.inputEl.value = ${JSON.stringify(text)};
  view.inputEl.dispatchEvent(new Event('input'));
  await sleep(1500);`);
const open = (path) => app.run(`
  await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath(${JSON.stringify(path)}));
  await sleep(1200);`);

try {
  await app.waitFor('return !!(window.app && app.workspace && app.workspace.layoutReady);', 'Obsidian to finish loading', 60000);
  await app.run(`
    const until = Date.now() + 5000;
    const trust = () => [...document.querySelectorAll('.modal-container button')].find((b) => /Trust author/.test(b.innerText));
    while (Date.now() < until && !trust() && !app.plugins.isEnabled()) await sleep(100);
    if (trust()) trust().click();
    await sleep(500);
    if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
    await app.plugins.loadManifests();
    await app.plugins.enablePluginAndSave('${ID}');
    if (app.setting && app.setting.close) app.setting.close();`);
  await app.waitFor(`return ${P}.ready === true;`, 'plugin start');
  const built = await app.run(`
    const p = ${P};
    Object.assign(p.settings, { desktopUrl: ${JSON.stringify(OLLAMA_URL)}, model: ${JSON.stringify(MODEL)}, excludeFolders: 'Templates',
                                answerModel: ${JSON.stringify(ANSWER_MODEL)}, maxResults: 4 });
    Object.assign(p.settings, p.constructor.presets?.[${JSON.stringify(MODEL)}] || {});
    await p.saveSettings();
    await app.commands.executeCommandById('${ID}:open');
    await sleep(400);
    app.workspace.rightSplit.setSize(380);
    await p.indexer.update();
    return { notes: p.indexer.indexed(), error: p.indexer.error };`);
  if (built.error || !built.notes) throw new Error(`The index was not built: ${built.error || 'no notes'}`);

  // 1. A search whose words are not in the note it finds, with that note opened from the list.
  await type('insects destroying my vegetables');
  const top = await app.run(`${VIEW}
    const row = view.resultsEl.querySelector('.lns-result');
    const found = row.querySelector('.lns-title').innerText + ' > ' + (row.querySelector('.lns-trail')?.innerText || '');
    row.click();
    await sleep(1200);
    return found;`);
  if (top !== 'Tomato Garden > Pests') throw new Error(`The README says this search finds Tomato Garden > Pests, but it found ${top}`);
  await shot('search');

  // 2. The same panel with a quoted part.
  await open('Car Maintenance.md');
  await type('oil "0W-20"');
  await shot('exact', 'panel', 1.5);

  // 3. An answer.
  const answer = await app.run(`${VIEW}
    view.inputEl.value = 'Which oil does the truck take, and how often should I change it?';
    view.askEl.click();
    await sleep(200);
    const until = Date.now() + 240000;
    while (Date.now() < until && view.asking) await sleep(100);
    await sleep(400);
    activeDocument.activeElement && activeDocument.activeElement.blur();
    return { text: view.answerEl.querySelector('.lns-answer-text')?.innerText || '', error: view.answerEl.querySelector('.lns-error')?.innerText || '' };`);
  if (answer.error || !answer.text) throw new Error(`No answer: ${answer.error || 'empty'}`);
  await shot('answer', 'panel', 1.5);
  console.log(`answer: ${answer.text.replace(/\s+/g, ' ')}`);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  await app.close();
}
