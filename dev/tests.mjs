// End-to-end checks of the plugin inside a real (hidden, separate) Obsidian.
// Started by run-tests.sh, which provides the display, the dummy vault and the stub.
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { launch } from './harness.mjs';

const { RUN_DIR, OLLAMA_URL, STUB_LOG, SHOTS, MODEL } = process.env;
const REAL = !!MODEL;                       // testing against a real Ollama model
const ID = 'local-note-search';
const P = `app.plugins.plugins['${ID}']`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
// What the stand-in for Ollama was asked, one entry per request.
const stubLog = () => (existsSync(STUB_LOG) ? readFileSync(STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const requests = () => stubLog().filter((entry) => entry.path === '/api/embed').length;
const chats = () => stubLog().filter((entry) => entry.path === '/api/chat');

mkdirSync(SHOTS, { recursive: true });
let app = await launch({ runDir: RUN_DIR });

// Screenshot of the main window, without leftover pop-up notices from earlier checks.
const shot = async (name) => {
  await app.run(`for (const d of new Set([document, activeDocument])) d.querySelectorAll('.notice').forEach((n) => n.remove());`);
  await app.screenshot(`${SHOTS}/${name}${REAL ? '-real' : ''}.png`);
};

// Runs inside Obsidian: what the answer box shows for the last question in it.
const READ = `
  const read = (view, extra = {}) => {
    const box = view.answerEl;
    const turns = [...box.querySelectorAll('.lns-turn')];
    const turn = turns[turns.length - 1];
    const body = turn && turn.querySelector('.lns-answer-text');
    const shown = (el) => !!el && el.isConnected && !el.classList.contains('lns-hidden');
    return {
      ...extra, after: view.askEl.innerText, busy: !!view.asking, turns: turns.length,
      question: turn?.querySelector('.lns-question')?.innerText,
      text: body ? body.innerText : '',
      firstText: box.querySelector('.lns-answer-text')?.innerText || '',
      cites: body ? [...body.querySelectorAll('.lns-cite')].map((c) => c.innerText) : [],
      sources: turn ? [...turn.querySelectorAll('.lns-source')].map((s) => [...s.children].map((c) => c.innerText).join(' ').replace(/\\s+/g, ' ').trim()) : [],
      note: turn?.querySelector('.lns-note')?.innerText || '',
      error: turn?.querySelector('.lns-error')?.innerText || '',
      unsafe: box.querySelectorAll('img, a, script, iframe').length,
      strong: body ? body.querySelectorAll('strong').length : 0,
      code: body ? body.querySelectorAll('code').length : 0,
      items: body ? body.querySelectorAll('li').length : 0,
      rows: view.resultsEl.querySelectorAll('.lns-result').length,
      title: document.title,
      follow: shown(view.followRow), full: shown(view.fullEl),
      known: view.thread ? view.thread.sources.map((s) => s.file.basename + ' › ' + s.hit.heading) : [],
    };
  };
  const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
  const finished = async () => {
    const until = Date.now() + 240000;
    while (Date.now() < until && view.asking) await sleep(50);
    await sleep(150);
  };`;

// Type a question into the panel, press Ask, wait for the answer and report what the answer box shows.
// With stopAfter the button is pressed a second time (it then reads Stop) after that many milliseconds.
const askInPanel = (question, { stopAfter = 0 } = {}) => app.run(`${READ}
  view.inputEl.value = ${JSON.stringify(question)};
  const started = Date.now();
  view.askEl.click();
  await sleep(50);
  const label = view.askEl.innerText;
  ${stopAfter ? `await sleep(${stopAfter}); view.askEl.click();` : ''}
  await finished();
  return read(view, { label, ms: Date.now() - started - 150 });`);

// The same for the follow-up box under an answer, sent with Enter or with its button.
const followInPanel = (question, { stopAfter = 0, button = false } = {}) => app.run(`${READ}
  view.followEl.focus();
  view.followEl.value = ${JSON.stringify(question)};
  ${button ? `view.followRow.querySelector('button').click();` : `view.followEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));`}
  await sleep(50);
  const label = view.askEl.innerText;
  const hiddenMeanwhile = view.followRow.classList.contains('lns-hidden');
  ${stopAfter ? `await sleep(${stopAfter}); view.askEl.click();` : ''}
  await finished();
  return read(view, { label, hiddenMeanwhile, emptied: view.followEl.value === '', focused: document.activeElement === view.followEl });`);

async function ready() {
  await app.waitFor('return !!(window.app && app.workspace && app.workspace.layoutReady);', 'Obsidian to finish loading', 60000);
}

try {
  // ------------------------------------------------------------ start-up
  await ready();
  const version = await app.run(`
    const until = Date.now() + 5000;
    const trust = () => [...document.querySelectorAll('.modal-container button')].find((b) => /Trust author/.test(b.innerText));
    while (Date.now() < until && !trust() && !app.plugins.isEnabled()) await sleep(100);
    if (trust()) trust().click();
    await sleep(500);
    if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
    await app.plugins.loadManifests();
    await app.plugins.enablePluginAndSave('${ID}');
    if (app.setting && app.setting.close) app.setting.close();
    return { obsidian: navigator.userAgent.match(/obsidian\\/([\\d.]+)/i)?.[1], loaded: !!${P} };`);
  check('plugin loads in Obsidian', version.loaded, `Obsidian ${version.obsidian}`);
  await app.waitFor(`return ${P}.ready === true;`, 'plugin start');
  const firstRun = await app.run(`const s = ${P}.settings; return { answer: s.answerModel, embed: s.model, keep: s.answerKeep };`);
  check('a new install has no answer model picked yet', firstRun.answer === '' && firstRun.embed === 'embeddinggemma' && firstRun.keep === '5m', JSON.stringify(firstRun));

  // ------------------------------------------------------------ chunking
  const chunks = await app.run(`
    const cut = ${P}.constructor.chunkNote;
    const note = ['---', 'tags: [x]', '---', 'intro line', '# One', 'alpha', '## Two', 'beta',
                  '\`\`\`', '# not a heading', '\`\`\`', '# Three', '', '## Empty', '# Four', 'delta'].join('\\n');
    const long = 'word '.repeat(700).trim();
    const data = '![pasted](data:image/png;base64,' + 'iVBORw0KGgo+/'.repeat(400) + '==)';
    return { parts: cut(note, 1500), long: cut('# L\\n' + long, 1500), blank: cut('\\n\\n  \\n', 1500), none: cut('', 1500),
             data: cut('# Pic\\nbefore\\n' + data + '\\nafter', 1500), onlyData: cut(data + '\\n' + data, 1500),
             cjk: cut('字'.repeat(1400), 1500), url: cut('see https://example.org/' + 'path-part/'.repeat(80) + ' for more', 1500) };`);
  const trail = chunks.parts.map((c) => `${c.h}@${c.s}`).join(' | ');
  check('chunking: frontmatter skipped, heading trail kept, code block not split',
    trail === '@3 | One@4 | One > Two@6 | Four@14', trail);
  check('chunking: text in a code block stays with its section', chunks.parts[2].text.includes('# not a heading'));
  check('chunking: one very long line becomes several pieces with offsets',
    chunks.long.length === 3 && chunks.long.every((c) => c.text.length <= 1500) && chunks.long[1].o > 0 && chunks.long[1].s === 1,
    `${chunks.long.length} pieces, offsets ${chunks.long.map((c) => c.o).join(',')}`);
  check('chunking: empty and blank notes give no pieces', chunks.blank.length === 0 && chunks.none.length === 0);
  check('chunking: packed data inside a note is left out, the writing around it stays',
    chunks.data.length === 1 && chunks.data[0].text === 'before\n![pasted](data:image/png;base64,\nafter' && chunks.data[0].s === 0 && chunks.data[0].e === 3,
    `${chunks.data.length} piece(s): ${JSON.stringify(chunks.data[0]?.text.slice(0, 60))}`);
  check('chunking: a long web address is cut out of its sentence, and little is left of a note that is all data',
    chunks.url.length === 1 && chunks.url[0].text === 'see https://example.\n for more' && chunks.onlyData.length === 1 && chunks.onlyData[0].text.length < 80,
    `${JSON.stringify(chunks.url[0]?.text)}, data-only note: ${JSON.stringify(chunks.onlyData.map((c) => c.text))}`);
  check('chunking: a long line without spaces that is writing is kept whole',
    chunks.cjk.length === 1 && chunks.cjk[0].text.length === 1400, `${chunks.cjk.length} piece(s)`);

  // ------------------------------------------------------------ indexing
  const before = requests();
  const built = await app.run(`
    const p = ${P};
    Object.assign(p.settings, { desktopUrl: ${JSON.stringify(OLLAMA_URL)}, excludeFolders: 'Templates' ${REAL ? `, model: ${JSON.stringify(MODEL)}` : ''} });
    ${REAL ? `Object.assign(p.settings, p.constructor.presets?.[${JSON.stringify(MODEL)}] || {});` : ''}
    await p.saveSettings();
    p.indexer.eventDelay = 400;
    await app.commands.executeCommandById('${ID}:open');
    await sleep(400);
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    const first = view.statusEl.innerText.replace(/\\s+/g, ' ').trim();
    const started = Date.now();
    view.statusEl.querySelector('button').click();
    await sleep(30);
    const deadline = Date.now() + 180000;
    while (Date.now() < deadline && (p.indexer.running || p.indexer.waiting())) await sleep(25);
    const journal = p.indexer.records.get('Long Journal Entry.md');
    let sections = 0; for (const r of p.indexer.records.values()) sections += r.n;
    return { first, indexed: p.indexer.indexed(), waiting: p.indexer.waiting(), error: p.indexer.error, sections,
             ms: Date.now() - started, dim: journal && journal.dim,
             journal: journal && { n: journal.n, s: journal.s, o: journal.o },
             template: p.indexer.records.has('Templates/Daily.md'), empty: p.indexer.records.get('Empty Note.md')?.n };`);
  check('panel: before the first build it offers to build the index', /^No index yet \(13 notes\)\. Build index$/.test(built.first), built.first);
  check('first build indexes every note outside the excluded folder',
    built.indexed === 13 && built.waiting === 0 && !built.error && !built.template,
    `${built.indexed} notes, ${built.sections} sections, ${built.dim} numbers each, ${built.ms} ms`);
  check('an empty note is still indexed by its name', built.empty === 1);
  check('a long paragraph is indexed as several pieces of the same line',
    built.journal && built.journal.n >= 2 && new Set(built.journal.s.slice(1)).size === 1 && new Set(built.journal.o).size === built.journal.n,
    JSON.stringify(built.journal));
  if (!REAL) check('sections from many notes share requests', requests() - before <= 4, `${requests() - before} requests for ${built.sections} sections`);

  // ------------------------------------------------------------ searching
  const find = (query) => app.run(`return (await ${P}.search(${JSON.stringify(query)})).map(h => ({ path: h.path, heading: h.heading, line: h.line, score: +h.score.toFixed(3) }));`);
  const brisket = await find(REAL ? 'how long should smoked meat rest before slicing' : 'brisket bark butcher paper wrap');
  check('search ranks the right note first', brisket[0]?.path === 'Smoked Brisket.md', `${brisket[0]?.path} › ${brisket[0]?.heading} ${brisket[0]?.score}`);
  const oil = await find(REAL ? 'when do I need to service the truck engine' : 'engine oil quarts drain plug');
  check('search finds the section, not only the note', oil[0]?.path === 'Car Maintenance.md' && /Oil change/.test(oil[0]?.heading), `${oil[0]?.path} › ${oil[0]?.heading}`);
  check('excluded folder never shows up', ![...brisket, ...oil].some((h) => h.path.startsWith('Templates/')));
  const perNote = Math.max(...Object.values(brisket.reduce((m, h) => ({ ...m, [h.path]: (m[h.path] || 0) + 1 }), {})));
  check('at most 3 results per note', perNote <= 3, `max ${perNote}`);
  if (REAL) {
    const extra = {
      'keeping pests off my vegetables': 'Tomato Garden.md',
      'how do I connect to my house when I am travelling': 'Home Network.md',
      'what did we decide about the release date': 'Team Meeting 2026-03-02.md',
      'building a small routine every day': 'Book Notes - Habits.md',
      'bread dough rising': 'Sourdough Starter.md',
      'leg day exercises': 'Workout Plan.md',
      'national park permits': 'Zion Trip Plan.md',
      'how much money do I set aside each month': 'Monthly Budget.md',
    };
    for (const [query, expected] of Object.entries(extra)) {
      const hits = await find(query);
      check(`meaning search: "${query}"`, hits[0]?.path === expected, `${hits[0]?.path} › ${hits[0]?.heading} ${hits[0]?.score}`);
    }
  }

  // ------------------------------------------------------------ keeping up with edits
  const edited = await app.run(`
    const p = ${P}; const vault = app.vault;
    const file = vault.getAbstractFileByPath('Tomato Garden.md');
    await vault.modify(file, (await vault.read(file)) + '\\n## Harvest\\nPick the zeppelin tomatoes when they turn purple.\\n');
    await vault.create('Kayak Notes.md', '# Kayak Notes\\nThe kayak paddle is stored behind the water heater.\\n');
    const until = Date.now() + 15000;
    while (Date.now() < until && (p.indexer.waiting() || p.indexer.running || p.indexer.pending.size)) await sleep(100);
    const hits = await p.search(${JSON.stringify(REAL ? 'when to pick the purple tomatoes' : 'zeppelin tomatoes purple')});
    const kayak = await p.search(${JSON.stringify(REAL ? 'where is the boat paddle kept' : 'kayak paddle water heater')});
    return { waiting: p.indexer.waiting(), top: hits[0] && hits[0].path + ' › ' + hits[0].heading, kayak: kayak[0] && kayak[0].path };`);
  check('an edited note is re-indexed by itself', edited.waiting === 0 && edited.top === 'Tomato Garden.md › Tomato Garden > Harvest', edited.top);
  check('a new note is indexed by itself', edited.kayak === 'Kayak Notes.md', edited.kayak);

  const moved = await app.run(`
    const p = ${P}; const vault = app.vault;
    await app.fileManager.renameFile(vault.getAbstractFileByPath('Kayak Notes.md'), 'Projects/Boat Notes.md');
    await vault.delete(vault.getAbstractFileByPath('Sourdough Starter.md'));
    const until = Date.now() + 15000;
    while (Date.now() < until && (p.indexer.waiting() || p.indexer.running || p.indexer.pending.size)) await sleep(100);
    const stored = await p.indexer.store.all();
    return { oldGone: !p.indexer.records.has('Kayak Notes.md'), newThere: p.indexer.records.get('Projects/Boat Notes.md')?.n > 0,
             deleted: !p.indexer.records.has('Sourdough Starter.md'), indexed: p.indexer.indexed(),
             saved: stored.length, savedPaths: stored.map(r => r.path).includes('Projects/Boat Notes.md') && !stored.map(r => r.path).includes('Sourdough Starter.md') };`);
  check('rename and delete are followed', moved.oldGone && moved.newThere && moved.deleted && moved.indexed === 13, JSON.stringify(moved));
  check('the saved index matches what is in memory', moved.saved === 13 && moved.savedPaths, `${moved.saved} saved records`);

  // ------------------------------------------------------------ when things go wrong
  if (!REAL) {
    const wrong = await app.run(`
      const p = ${P}; const out = {};
      const good = { ...p.settings };
      p.settings.model = 'missing-model';
      try { await p.search('x'); out.search = 'no error'; } catch (e) { out.search = e.message; }
      await p.indexer.update();
      out.afterMissing = { error: p.indexer.error, waiting: p.indexer.waiting(), running: p.indexer.running };
      p.settings.model = good.model;
      out.backToGood = { indexed: p.indexer.indexed(), waiting: p.indexer.waiting() };
      p.indexer.queue.clear();

      p.settings.desktopUrl = 'http://127.0.0.1:9';
      try { await p.search('x'); out.offline = 'no error'; } catch (e) { out.offline = e.message; }
      p.settings.desktopUrl = good.desktopUrl;

      await app.vault.create('Bad Note.md', 'FAILFAILFAIL');
      await app.vault.create('Good Neighbour.md', 'A perfectly ordinary note about lighthouses.');
      const until = Date.now() + 15000;
      while (Date.now() < until && (p.indexer.waiting() || p.indexer.running || p.indexer.pending.size)) await sleep(100);
      out.bad = { failed: p.indexer.failed(), neighbour: p.indexer.records.get('Good Neighbour.md')?.n, error: p.indexer.error, waiting: p.indexer.waiting() };
      await app.vault.delete(app.vault.getAbstractFileByPath('Bad Note.md'));
      await app.vault.delete(app.vault.getAbstractFileByPath('Good Neighbour.md'));
      await sleep(300);
      return out;`);
    check('unknown model: search explains it', /404/.test(wrong.search) && /not found/.test(wrong.search), wrong.search);
    check('unknown model: indexing stops, keeps the notes queued, and the old index survives',
      /not found/.test(wrong.afterMissing.error || '') && wrong.afterMissing.waiting === 13 && !wrong.afterMissing.running
      && wrong.backToGood.indexed === 13 && wrong.backToGood.waiting === 0, JSON.stringify(wrong.afterMissing));
    check('Ollama unreachable: search explains it', /Could not reach Ollama at http:\/\/127\.0\.0\.1:9/.test(wrong.offline), wrong.offline);
    check('one rejected note does not block the others',
      wrong.bad.failed.join() === 'Bad Note.md' && wrong.bad.neighbour === 1 && !wrong.bad.error && wrong.bad.waiting === 0, JSON.stringify(wrong.bad));
  }

  // ------------------------------------------------------------ the panel
  const query = REAL ? 'how long should smoked meat rest' : 'brisket rest cooler probe';
  await app.run(`await app.commands.executeCommandById('${ID}:open');`);
  const panel = await app.run(`
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    view.inputEl.value = ${JSON.stringify(query)};
    view.inputEl.dispatchEvent(new Event('input'));
    const until = Date.now() + 10000;
    while (Date.now() < until && !view.resultsEl.querySelector('.lns-result')) await sleep(100);
    const rows = [...view.resultsEl.querySelectorAll('.lns-result')];
    return { rows: rows.length, status: view.statusEl.innerText.trim(), title: rows[0]?.querySelector('.lns-title')?.innerText,
             trail: rows[0]?.querySelector('.lns-trail')?.innerText, snippet: rows[0]?.querySelector('.lns-snippet')?.innerText };`);
  check('panel: typing shows results', panel.rows > 0 && panel.title === 'Smoked Brisket', `${panel.rows} rows, first: ${panel.title} / ${panel.trail}`);
  check('panel: status line', /^13 notes indexed\.$/.test(panel.status), panel.status);
  check('panel: heading trail does not repeat the note name', panel.trail === 'The cook', panel.trail);
  check('panel: snippet is the section text without its heading', !!panel.snippet && !panel.snippet.startsWith('#'), panel.snippet);
  await shot('search-panel');
  const opened = await app.run(`
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    view.resultsEl.querySelector('.lns-result').click();
    await sleep(800);
    const file = app.workspace.getActiveFile();
    const editor = app.workspace.activeEditor && app.workspace.activeEditor.editor;
    const line = editor ? editor.getCursor().line : -1;
    return { file: file && file.path, line, text: editor ? editor.getLine(line) : null };`);
  check('panel: clicking a result opens the note at that section', opened.file === 'Smoked Brisket.md' && /^## /.test(opened.text || ''), `${opened.file} line ${opened.line}: ${opened.text}`);

  // ------------------------------------------------------------ related notes
  const embedded = requests();
  const related = await app.run(`
    const p = ${P};
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    const wait = async (test) => { const until = Date.now() + 8000; while (Date.now() < until && !test()) await sleep(50); return !!test(); };
    const state = () => ({ head: view.resultsEl.querySelector('.lns-heading')?.innerText || '', titles: [...view.resultsEl.querySelectorAll('.lns-title')].map((t) => t.innerText) });
    const open = (path) => app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath(path));
    window.lnsTest = { wait, state, open };
    const out = {};
    const started = performance.now();
    const list = await p.indexer.related('Tomato Garden.md', 10);
    out.ms = Math.round(performance.now() - started);
    out.paths = list.map((h) => h.path);
    out.scores = list.map((h) => +h.score.toFixed(3));
    out.first = list[0] && list[0].heading;
    out.outside = await p.indexer.related('Templates/Daily.md', 10);
    view.inputEl.value = ''; view.inputEl.dispatchEvent(new Event('input'));
    await wait(() => state().head === 'Related to Smoked Brisket');
    out.cleared = state();
    await open('Tomato Garden.md');
    await wait(() => state().head === 'Related to Tomato Garden');
    out.followed = state();
    return out;`);
  check('related: one row per note, closest first, never the note itself',
    related.paths.length === 10 && new Set(related.paths).size === 10 && !related.paths.includes('Tomato Garden.md')
    && related.scores.every((score, i) => i === 0 || score <= related.scores[i - 1]), `${related.paths.slice(0, 4).join(', ')}… ${related.scores.slice(0, 4).join(' ')} in ${related.ms} ms`);
  check('related: the note that shares a subject comes out on top',
    REAL ? related.paths.slice(0, 3).includes('Projects/Garden Shed.md') : related.paths[0] === 'Projects/Garden Shed.md', related.paths.slice(0, 3).join(', '));
  check('related: a note that is not in the index gives no list', related.outside === null);
  check('related: an empty search box lists notes related to the open one',
    related.cleared.head === 'Related to Smoked Brisket' && related.cleared.titles.length === 10 && !related.cleared.titles.includes('Smoked Brisket'),
    `${related.cleared.head}: ${related.cleared.titles.slice(0, 3).join(', ')}…`);
  check('related: the list follows the note that is opened',
    related.followed.head === 'Related to Tomato Garden' && (REAL ? related.followed.titles.slice(0, 3).includes('Garden Shed') : related.followed.titles[0] === 'Garden Shed'),
    `${related.followed.head}: ${related.followed.titles.slice(0, 3).join(', ')}…`);
  if (!REAL) check('related: nothing is sent to Ollama for it', requests() === embedded, `${requests() - embedded} requests`);
  await shot('related-panel');
  const relatedMore = await app.run(`
    const p = ${P};
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    const { wait, state, open } = window.lnsTest;
    const out = {};
    view.inputEl.value = ${JSON.stringify(query)}; view.inputEl.dispatchEvent(new Event('input'));
    await wait(() => !view.resultsEl.querySelector('.lns-heading') && view.resultsEl.querySelector('.lns-result'));
    out.typed = state();
    view.inputEl.value = ''; view.inputEl.dispatchEvent(new Event('input'));
    await wait(() => state().head === 'Related to Tomato Garden');

    app.workspace.rightSplit.collapse();
    await sleep(500);
    await open('Car Maintenance.md');
    await sleep(900);
    out.hidden = { ...state(), due: view.relatedDue === true };
    app.workspace.rightSplit.expand();
    await wait(() => state().head === 'Related to Car Maintenance');
    out.back = state();

    p.settings.showRelated = false; await p.saveSettings();
    await wait(() => !view.resultsEl.childElementCount);
    out.off = view.resultsEl.childElementCount;
    p.settings.showRelated = true; await p.saveSettings();
    await wait(() => state().head === 'Related to Car Maintenance');

    out.want = state().titles[0];
    view.resultsEl.querySelector('.lns-result').click();
    await wait(() => state().head === 'Related to ' + out.want);
    out.clicked = { active: app.workspace.getActiveFile()?.basename, ...state() };

    view.inputEl.value = 'something typed';
    await app.commands.executeCommandById('${ID}:related');
    await wait(() => state().head.startsWith('Related to'));
    out.command = { input: view.inputEl.value, ...state() };
    return out;`);
  check('related: typing a search takes the list away', !relatedMore.typed.head && relatedMore.typed.titles[0] === 'Smoked Brisket', relatedMore.typed.titles[0]);
  check('related: while the panel is hidden the list is left alone, and it catches up when the panel is shown again',
    relatedMore.hidden.head === 'Related to Tomato Garden' && relatedMore.hidden.due && relatedMore.back.head === 'Related to Car Maintenance',
    `hidden: ${relatedMore.hidden.head} (due ${relatedMore.hidden.due}), shown: ${relatedMore.back.head}`);
  check('related: can be switched off in the settings', relatedMore.off === 0);
  check('related: clicking a row opens that note, and the list moves on to it',
    relatedMore.clicked.active === relatedMore.want && relatedMore.clicked.head === `Related to ${relatedMore.want}`, `${relatedMore.want} → ${relatedMore.clicked.head}`);
  check('related: the command empties the search box and shows the list',
    relatedMore.command.input === '' && relatedMore.command.head === `Related to ${relatedMore.want}`, JSON.stringify({ input: relatedMore.command.input, head: relatedMore.command.head }));

  // ------------------------------------------------------------ answers
  const oneTurn = (question) => `[{ question: ${JSON.stringify(question)}, sources: [{ title: 'T', heading: 'T > H', text: 'body' }] }]`;
  if (!REAL) {
    await app.run(`const p = ${P}; p.settings.answerModel = 'stub-chat'; await p.saveSettings();`);
    let mark = chats().length;
    const asked = await askInPanel('brisket rest cooler probe');
    check('ask: the button reads Stop while the answer is written, then Ask again',
      asked.label === 'Stop' && asked.after === 'Ask' && !asked.busy, `${asked.label} / ${asked.after}`);
    check('ask: the model gets the question and the best sections',
      asked.text.includes('Stub answer to "brisket rest cooler probe".')
      && asked.text.includes('I was given 8 excerpts. The first is headed "Smoked Brisket > The cook"'), asked.text.slice(0, 150).replace(/\n/g, ' '));
    check('ask: citations become numbered links, a number that matches nothing stays as text',
      asked.cites.join() === '1,2,1,3,2' && asked.text.includes('[99]'), asked.cites.join());
    check('ask: bold, code and lists are laid out', asked.strong === 1 && asked.code === 1 && asked.items === 4,
      `${asked.strong} bold, ${asked.code} code, ${asked.items} list items`);
    check('ask: nothing the model writes becomes a link, a picture or HTML',
      asked.unsafe === 0 && asked.text.includes('<img src=x') && asked.text.includes('[a link](http://example.invalid/a)') && asked.title !== 'HACKED',
      `${asked.unsafe} such elements`);
    check('ask: the sections it cited are listed underneath',
      asked.sources.length === 3 && asked.sources[0] === '1 Smoked Brisket › The cook', JSON.stringify(asked.sources));
    check('ask: the last line says what was read', /^Read 8 sections · stub-chat · \d+ s$/.test(asked.note), asked.note);
    check('ask: the matching sections are listed below the answer', asked.rows > 8, `${asked.rows} rows`);
    let sent = chats().slice(mark);
    check('ask: one streamed request with thinking switched off',
      sent.length === 1 && sent[0].stream === true && sent[0].think === false && sent[0].status === 200, JSON.stringify(sent));
    check('ask: Ollama is asked to keep the answer model for 5 minutes unless set otherwise', sent[0].keep_alive === '5m', JSON.stringify(sent[0].keep_alive));

    const cited = await app.run(`
      const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
      const want = view.thread.sources[1];
      view.answerEl.querySelectorAll('.lns-cite')[1].click();
      await sleep(800);
      const file = app.workspace.getActiveFile();
      const editor = app.workspace.activeEditor && app.workspace.activeEditor.editor;
      return { file: file && file.path, line: editor ? editor.getCursor().line : -1, want: { file: want.file.path, line: want.hit.line } };`);
    check('ask: clicking a citation opens that section', cited.file === cited.want.file && cited.line === cited.want.line, JSON.stringify(cited));

    const direct = await app.run(`
      const p = ${P}; let pieces = 0; let thinking = 0;
      p.settings.answerThink = true;
      const result = await p.answer(${oneTurn('q')}, (u) => { pieces++; if (u.thinking) thinking++; });
      p.settings.answerThink = false;
      return { pieces, thinking, text: result.text, noStream: !!p.noStream };`);
    check('ask: on a computer the answer arrives piece by piece',
      direct.pieces > 10 && !direct.noStream && direct.text.includes('The first is headed "T > H"'), `${direct.pieces} pieces`);
    check('ask: "think before answering" reaches the model and shows as thinking',
      direct.thinking === 3 && chats().at(-1).think === true, `${direct.thinking} thinking pieces`);

    mark = chats().length;
    const whole = await app.run(`
      const p = ${P}; const url = p.baseUrl(); const out = { pieces: 0 };
      const refuse = (on) => fetch(url + '/stub/refuse-origin', { method: 'POST', body: JSON.stringify({ on }) });
      await refuse(true);
      try {
        out.search = (await p.search('brisket')).length;
        out.text = (await p.answer(${oneTurn('q')}, () => { out.pieces++; })).text;
        out.noStream = p.noStream === true;
        await p.answer(${oneTurn('again')}, () => {});
      } catch (e) { out.error = e.message; }
      await refuse(false);
      await p.saveSettings();
      out.reset = p.noStream === false;
      return out;`);
    sent = chats().slice(mark).map((entry) => `${entry.status}${entry.stream === false ? ' whole' : ''}`);
    check('ask: when streaming is refused the answer still comes, in one piece',
      !whole.error && whole.search > 0 && whole.pieces === 1 && whole.noStream && whole.text.includes('The first is headed "T > H"'), JSON.stringify({ ...whole, text: undefined }));
    check('ask: after a refusal it stops trying to stream until the settings change',
      sent.join() === '403,200 whole,200 whole' && whole.reset, sent.join());

    mark = chats().length;
    await app.run(`
      const p = ${P};
      for (const keep of ['0', '1h', '', 'nonsense']) { p.settings.answerKeep = keep; await p.answer(${oneTurn('q')}, () => {}); }
      p.settings.answerKeep = '5m';
      return true;`);
    const kept = chats().slice(mark).map((entry) => JSON.stringify(entry.keep_alive)).join(' ');
    check('ask: the keep-loaded setting is sent as chosen, or left out for Ollama\'s own setting', kept === '0 "1h" "absent" "5m"', kept);

    mark = chats().length;
    const plain = await app.run(`
      const p = ${P}; p.settings.answerModel = 'no-think-model';
      const out = {};
      try { out.text = (await p.answer(${oneTurn('q')}, () => {})).text; } catch (e) { out.error = e.message; }
      p.settings.answerModel = 'missing-model';
      return out;`);
    sent = chats().slice(mark).map((entry) => `${entry.status} think=${entry.think} keep=${entry.keep_alive}`);
    check('ask: a model that cannot think is asked again without the switch',
      !plain.error && plain.text.includes('Stub answer') && sent.join() === '400 think=false keep=5m,200 think=absent keep=5m', plain.error || sent.join());

    await app.run(`${P}.settings.answerModel = '';`);
    const unset = await askInPanel('brisket rest cooler probe');
    check('ask: with no answer model picked, the answer box says where to pick one',
      unset.error === 'No answer model is set. Add one in the plugin settings.' && unset.after === 'Ask' && !unset.text, unset.error);
    await app.run(`${P}.settings.answerModel = 'missing-model';`);
    const missing = await askInPanel('brisket rest cooler probe');
    check('ask: an unknown model is explained in the answer box',
      /404/.test(missing.error) && /not found/.test(missing.error) && missing.after === 'Ask' && !missing.text, missing.error);
    await app.run(`${P}.settings.answerModel = 'stub-chat';`);

    const stopped = await askInPanel('SLOWSLOW brisket rest cooler probe', { stopAfter: 700 });
    await sleep(800);
    check('ask: Stop ends the answer and closes the connection',
      stopped.note === 'Stopped.' && stopped.after === 'Ask' && stopped.text.length > 0 && stopped.text.length < 120 && chats().at(-1).aborted === true,
      `"${stopped.text.replace(/\n/g, ' ')}" / ${stopped.note} / aborted ${chats().at(-1).aborted}`);

    const closed = await app.run(`
      const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
      view.answerEl.querySelector('.lns-close').click();
      return view.answerEl.childElementCount;`);
    check('ask: the answer box can be closed', closed === 0);

    // ---- follow-up questions
    const base = await askInPanel('brisket rest cooler probe');
    check('follow-up: a box for it appears under a finished answer', base.follow && !base.full && base.turns === 1 && base.known.length === 8);
    mark = chats().length;
    let embeds = stubLog().length;
    const more = await followInPanel('engine oil quarts drain plug');
    sent = chats().slice(mark);
    const searches = stubLog().slice(embeds).filter((entry) => entry.path === '/api/embed').map((entry) => entry.n);
    const added = more.known.length - 8;
    check('follow-up: asked under the answer, which stays where it is',
      more.turns === 2 && more.question === 'engine oil quarts drain plug' && more.firstText === base.text && more.text.includes('Stub answer to "engine oil quarts drain plug".')
      && more.label === 'Stop' && more.hiddenMeanwhile && more.follow && more.emptied && more.focused,
      JSON.stringify({ turns: more.turns, label: more.label, hiddenMeanwhile: more.hiddenMeanwhile, follow: more.follow, emptied: more.emptied, focused: more.focused }));
    check('follow-up: the model is given the conversation so far',
      sent.length === 1 && sent[0].messages === 4 && more.text.includes('This is question 2, after "brisket rest cooler probe", which I answered with "Stub answer to".'),
      `${sent[0]?.messages} messages | ${more.text.match(/This is question[^.]*\./)?.[0]}`);
    check('follow-up: it is searched for by itself and together with the question before it', searches.join() === '2', `texts per request: ${searches.join()}`);
    check('follow-up: the section it is about is found and added',
      added > 0 && !base.known.includes('Car Maintenance › Car Maintenance > Oil change') && more.known.includes('Car Maintenance › Car Maintenance > Oil change'),
      `${added} added: ${more.known.slice(8).join('; ')}`);
    const numbers = more.known.slice(8).map((_, i) => 9 + i);
    check('follow-up: new sections are numbered on from the earlier ones, which are not sent again',
      more.text.includes(`I was given ${more.known.length} excerpts.`) && more.text.includes(`New excerpts: ${numbers.join(', ')}.`)
      && more.cites.includes(String(more.known.length)) && more.sources.some((line) => line.startsWith(`${more.known.length} `)),
      `${more.text.match(/New excerpts[^.]*\./)?.[0]} | chips ${more.cites.join()}`);
    check('follow-up: the last line says how much more was read',
      new RegExp(`^Read ${added} more section${added === 1 ? '' : 's'} · stub-chat · \\d+ s$`).test(more.note), more.note);
    const far = await app.run(`
      const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
      const n = view.thread.sources.length; const want = view.thread.sources[n - 1];
      const turns = view.answerEl.querySelectorAll('.lns-turn');
      [...turns[turns.length - 1].querySelectorAll('.lns-cite')].find((chip) => chip.innerText === String(n)).click();
      await sleep(800);
      const file = app.workspace.getActiveFile();
      const editor = app.workspace.activeEditor && app.workspace.activeEditor.editor;
      return { file: file && file.path, line: editor ? editor.getCursor().line : -1, want: { file: want.file.path, line: want.hit.line } };`);
    check('follow-up: a citation of a newly added section opens it', far.file === far.want.file && far.line === far.want.line, JSON.stringify(far));

    await app.run(`${P}.settings.answerModel = 'missing-model';`);
    const failed = await followInPanel('tires winter november');
    await app.run(`${P}.settings.answerModel = 'stub-chat';`);
    check('follow-up: one that fails says why and leaves the conversation as it was',
      /404/.test(failed.error) && failed.turns === 3 && failed.known.length === more.known.length && failed.follow, `${failed.error} | ${failed.known.length} sections`);
    mark = chats().length;
    const third = await followInPanel('tires winter november', { button: true });
    check('follow-up: the next one carries on from the last answer that came',
      chats().slice(mark)[0]?.messages === 6 && third.turns === 4 && third.text.includes('This is question 3, after "engine oil quarts drain plug"')
      && third.text.includes(`I was given ${third.known.length} excerpts.`) && third.known.some((name) => /Tires/.test(name)),
      `${chats().slice(mark)[0]?.messages} messages | ${third.text.match(/This is question[^,]*,[^,]*/)?.[0]}`);
    const cut = await followInPanel('SLOWSLOW battery terminals', { stopAfter: 700 });
    await sleep(500);
    check('follow-up: Stop keeps what was written, and more can still be asked',
      cut.note === 'Stopped.' && cut.text.length > 0 && cut.text.length < 120 && cut.follow && chats().at(-1).aborted === true, `"${cut.text.replace(/\n/g, ' ')}" / ${cut.note}`);

    const limits = await app.run(`
      const p = ${P};
      const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
      const hidden = (el) => el.classList.contains('lns-hidden');
      const out = {};
      p.settings.followUps = false; view.showAnswer(view.thread);
      out.off = hidden(view.followRow) && hidden(view.fullEl);
      p.settings.followUps = true; view.showAnswer(view.thread);
      out.on = !hidden(view.followRow) && hidden(view.fullEl);
      const text = view.thread.sources[0].text;
      view.thread.sources[0].text = 'x'.repeat(70000); view.showAnswer(view.thread);
      out.full = hidden(view.followRow) && !hidden(view.fullEl);
      view.thread.sources[0].text = text; view.showAnswer(view.thread);
      out.back = !hidden(view.followRow) && hidden(view.fullEl);
      return out;`);
    check('follow-up: the box can be switched off in the settings', limits.off && limits.on, JSON.stringify(limits));
    check('follow-up: a conversation that has grown too long says so instead', limits.full && limits.back, JSON.stringify(limits));

    mark = chats().length;
    const fresh = await askInPanel('brisket rest cooler probe');
    check('ask: a question in the search box starts a new conversation',
      fresh.turns === 1 && fresh.known.length === 8 && chats().slice(mark)[0]?.messages === 2, `${fresh.turns} turn, ${chats().slice(mark)[0]?.messages} messages`);
    await followInPanel('engine oil quarts drain plug');
  } else {
    await app.run(`const p = ${P}; p.settings.answerModel = ${JSON.stringify(process.env.ANSWER_MODEL || 'qwen3.8:27b')}; await p.saveSettings();`);
    const oil = await askInPanel('Which oil does the truck take, and how often should I change it?');
    check('ask (real model): answers from the right note and cites it',
      /0W-20/i.test(oil.text) && /5,?000/.test(oil.text) && oil.cites.length > 0 && oil.sources.some((s) => /Car Maintenance/.test(s)) && !oil.error,
      `${oil.note} | ${oil.error || oil.text.replace(/\n+/g, ' ')} | sources: ${oil.sources.join('; ')}`);
    const none = await askInPanel('What is my passport number?');
    check('ask (real model): says so when the notes do not cover it',
      !none.error && none.text.length > 0 && !/\d{5,}/.test(none.text) && /not|n[’']t|no /i.test(none.text),
      `${none.note} | ${none.error || none.text.replace(/\n+/g, ' ')}`);
    const direct = await app.run(`
      const p = ${P}; let pieces = 0;
      const result = await p.answer([{ question: 'What does the note say?', sources: [{ title: 'Kettle', heading: '', text: 'The kettle is descaled with citric acid on the first Sunday of each month.' }] }], () => { pieces++; });
      return { pieces, text: result.text, noStream: !!p.noStream };`);
    check('ask (real model): the real Ollama lets Obsidian show the answer as it is written',
      direct.pieces > 3 && !direct.noStream && /citric/i.test(direct.text), `${direct.pieces} pieces: ${direct.text.replace(/\n+/g, ' ')}`);
    const rest = await askInPanel('How long should the brisket rest after cooking, and where?');
    check('ask (real model): a second question about another note',
      /two hours|2 hours/i.test(rest.text) && /cooler/i.test(rest.text) && rest.sources.some((s) => /Smoked Brisket/.test(s)) && rest.unsafe === 0,
      `${rest.note} | ${rest.error || rest.text.replace(/\n+/g, ' ')} | sources: ${rest.sources.join('; ')}`);
    const pull = await followInPanel('And at what temperature do I take it off the grill?');
    check('follow-up (real model): knows what "it" is from the question before',
      /203/.test(pull.text) && pull.turns === 2 && !pull.error && pull.firstText === rest.text,
      `${pull.note} | ${pull.error || pull.text.replace(/\n+/g, ' ')} | sources: ${pull.sources.join('; ')}`);
    const truck = await followInPanel('Something else: which oil does the truck take?');
    check('follow-up (real model): finds new sections when the subject changes',
      /0W-20/i.test(truck.text) && truck.sources.some((line) => /Car Maintenance/.test(line)) && truck.known.length > rest.known.length && truck.turns === 3,
      `${truck.note} | ${truck.error || truck.text.replace(/\n+/g, ' ')} | sources: ${truck.sources.join('; ')}`);
    // What Ollama itself says about the model that just answered.
    const name = await app.run(`return ${P}.settings.answerModel;`);
    const loaded = (await (await fetch(`${OLLAMA_URL}/api/ps`)).json()).models.find((model) => model.name === name || model.model === name);
    const minutes = loaded ? (Date.parse(loaded.expires_at) - Date.now()) / 60000 : -1;
    check('keep loaded (real Ollama): after an answer the model is due to unload in 5 minutes', minutes > 4.5 && minutes <= 5.05,
      loaded ? `${name} unloads in ${minutes.toFixed(2)} minutes` : `${name} is not loaded`);
  }
  await shot('answer-panel');

  // ------------------------------------------------------------ quoted words
  const quotes = await app.run(`
    const plugin = ${P}.constructor;
    const show = (query) => { const parsed = plugin.parseQuery(query); return [parsed.plain, ...parsed.exact.map((part) => part.phrase)]; };
    const part = (phrase) => plugin.parseQuery('"' + phrase + '"').exact[0];
    const has = (phrase, text) => !!part(phrase).find(text.toLowerCase());
    return {
      untouched: show('how  long to  rest'), straight: show('oil "0W-20" change'),
      curly: show('“engine oil” and „drain plug“ «washer»'), open: show('oil "0W-20'), empty: show('oil ""'),
      whole: [has('203', 'pull it at 203 when'), has('203', 'room 1203'), has('203', 'in 2030'), has('oil', 'Oil.'), has('oil', 'boil'), has('oil', 'oils')],
      spaced: [has('engine  oil', 'the engine\\noil is'), has('engine oil', 'engineoil')],
      marks: [has('C++', 'I like C++ a lot'), has('c++', 'abc++'), has('0w-20', 'quarts of 0W-20 and'), has('a.b', 'axb')],
      words: [plugin.hasWord(plugin.wordList('Quarts of 0W-20, please'), part('0W-20').words[1]),
              plugin.hasWord(plugin.wordList('Quarts of 5W-30'), part('0W-20').words[0]), plugin.wordList('a b a B c').length],
    };`);
  check('quoted words: a query without them is passed on untouched, also with a quote left open or empty',
    quotes.untouched.join('|') === 'how  long to  rest' && quotes.open.join('|') === 'oil "0W-20' && quotes.empty.join('|') === 'oil ""',
    JSON.stringify([quotes.untouched, quotes.open, quotes.empty]));
  check('quoted words: straight and curly quotes are understood, several at once too',
    quotes.straight.join('|') === 'oil 0W-20 change|0W-20' && quotes.curly.join('|') === 'engine oil and drain plug washer|engine oil|drain plug|washer',
    JSON.stringify([quotes.straight, quotes.curly]));
  check('quoted words: matched in any case and as whole words, with any white space between them',
    quotes.whole.join() === 'true,false,false,true,false,false' && quotes.spaced.join() === 'true,false' && quotes.marks.join() === 'true,false,true,false',
    JSON.stringify([quotes.whole, quotes.spaced, quotes.marks]));
  check('quoted words: a note\'s word list knows which words it has', quotes.words.join() === 'true,false,3', quotes.words.join());

  // Type a search into the panel, wait for it and report what the list shows.
  const typed = (query) => app.run(`
    const p = ${P};
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    await app.workspace.revealLeaf(view.leaf);
    view.later.cancel();
    view.inputEl.value = ${JSON.stringify(query)};
    p.exactStats = null;
    await view.search();
    const rows = [...view.resultsEl.querySelectorAll('.lns-result')].map((row) => ({
      title: row.querySelector('.lns-title').innerText, trail: row.querySelector('.lns-trail')?.innerText || '',
      snippet: row.querySelector('.lns-snippet')?.innerText || '', hits: [...row.querySelectorAll('.lns-hit')].map((hit) => hit.innerText),
    }));
    return { rows, exact: view.resultsEl.querySelector('.lns-exact')?.innerText || '', empty: view.resultsEl.querySelector('.lns-empty')?.innerText || '',
             stats: p.exactStats, notes: p.indexer.indexed() };`);
  const lists = await app.run(`return [...${P}.indexer.records.values()].filter((r) => r.n).every((r) => r.w instanceof Uint32Array && r.w.length > 0);`);
  check('quoted words: every indexed note has its word list', lists);
  const exactLoose = await typed('oil 0W-20');
  const exactOil = await typed('oil "0W-20"');
  check('quoted words: only sections that contain the quoted word are listed',
    exactOil.rows.length === 1 && exactOil.rows[0].title === 'Car Maintenance' && exactOil.rows[0].trail === 'Oil change' && exactOil.exact === 'Only sections that contain “0W-20”'
      && exactLoose.rows.length > 5 && exactLoose.exact === '',
    `${exactOil.rows.length} row(s) with quotes (${exactOil.exact}), ${exactLoose.rows.length} without`);
  check('quoted words: the word is picked out in the snippet, and the other notes were not read',
    exactOil.rows[0].hits.join() === '0W-20' && exactOil.rows[0].snippet.includes('0W-20') && exactOil.stats.read === 1 && exactOil.stats.skipped === exactOil.notes - 1,
    `picked out: ${exactOil.rows[0]?.hits.join()}; read ${exactOil.stats?.read}, skipped ${exactOil.stats?.skipped} of ${exactOil.notes} notes`);
  const exactOpened = await app.run(`
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    view.resultsEl.querySelector('.lns-result').click();
    await sleep(800);
    const editor = app.workspace.activeEditor && app.workspace.activeEditor.editor;
    return { file: app.workspace.getActiveFile()?.basename, line: editor ? editor.getCursor().line : -1, text: editor ? editor.getLine(editor.getCursor().line) : '' };`);
  check('quoted words: clicking the result opens the note at the line that has the word',
    exactOpened.file === 'Car Maintenance' && exactOpened.text.includes('0W-20'), `${exactOpened.file} line ${exactOpened.line}: ${exactOpened.text.slice(0, 50)}`);
  const exactBoth = await typed('"oil" “tires”');
  check('quoted words: with two of them a section must have both',
    exactBoth.rows.length === 1 && exactBoth.rows[0].trail === 'Tires' && exactBoth.exact === 'Only sections that contain “oil” and “tires”'
      && exactBoth.rows[0].hits.map((hit) => hit.toLowerCase()).sort().join() === 'oil,tires',
    `${exactBoth.rows.map((row) => row.trail).join('; ')} | ${exactBoth.exact} | ${exactBoth.rows[0]?.hits.join()}`);
  const exactNamed = await typed('"network"');
  check('quoted words: a word in the name of a note brings all of that note\'s sections',
    exactNamed.rows.length >= 3 && exactNamed.rows.every((row) => row.title === 'Home Network' && row.hits.includes('Network')),
    `${exactNamed.rows.length} rows: ${exactNamed.rows.map((row) => row.title + ' › ' + row.trail).join('; ')}`);
  const exactNowhere = await typed('"zzzqqq"');
  check('quoted words: a word that is nowhere says so, without reading a single note',
    exactNowhere.rows.length === 0 && exactNowhere.empty === 'No section contains “zzzqqq”.' && exactNowhere.stats.read === 0,
    `${exactNowhere.empty} (read ${exactNowhere.stats?.read} notes)`);
  const exactHalf = await typed('oil "0W-20');
  check('quoted words: a quote that is not closed yet changes nothing', exactHalf.exact === '' && exactHalf.rows.length > 5, `${exactHalf.rows.length} rows`);

  // A note that was edited a moment ago is found by its new words before it has been indexed again.
  const exactFresh = await app.run(`
    const p = ${P};
    const file = app.vault.getAbstractFileByPath('Tomato Garden.md');
    const before = await app.vault.read(file);
    p.settings.autoIndex = false;
    await app.vault.modify(file, before + '\\nThe xylophonic trellis went up in June.\\n');
    await sleep(300);
    const hits = await p.search('trellis "xylophonic"');
    const stats = p.exactStats;
    await app.vault.modify(file, before);
    p.settings.autoIndex = true;
    await p.indexer.update();
    return { hits: hits.map((hit) => hit.path), stats, waiting: p.indexer.waiting() };`);
  check('quoted words: a word typed into a note a moment ago is found before the note is indexed again',
    exactFresh.hits.length === 1 && exactFresh.hits[0] === 'Tomato Garden.md' && exactFresh.stats.read === 1 && exactFresh.waiting === 0, JSON.stringify(exactFresh));

  // An index from before this feature has no word lists: the search still works, and the lists are added.
  const beforeOld = requests();
  const exactOld = await app.run(`
    const p = ${P};
    const records = [...p.indexer.records.values()];
    records.forEach((record) => { delete record.w; });
    await p.indexer.store.put(records);
    const saved = (await p.indexer.store.all()).filter((record) => record.w).length;
    const hits = await p.search('oil "0W-20"');
    const read = p.exactStats.read;
    await p.indexer.update();
    const learned = [...p.indexer.records.values()].filter((r) => r.n).every((r) => r.w instanceof Uint32Array && r.w.length > 0);
    const kept = (await p.indexer.store.all()).filter((record) => record.n && record.w instanceof Uint32Array).length;
    await p.search('oil "0W-20"');
    return { saved, hits: hits.map((hit) => hit.path + ' › ' + hit.heading), read, learned, kept, notes: p.indexer.indexed(), after: p.exactStats.read };`);
  check('quoted words: an index made before this still gives the right result, by reading the notes',
    exactOld.saved === 0 && exactOld.hits.join() === 'Car Maintenance.md › Car Maintenance > Oil change' && exactOld.read === exactOld.notes, `read ${exactOld.read} of ${exactOld.notes} notes: ${exactOld.hits.join()}`);
  check('quoted words: such an index gets its word lists at the next update, and they are saved',
    exactOld.learned && exactOld.kept === exactOld.notes && exactOld.after === 1, `${exactOld.kept} of ${exactOld.notes} saved, next search read ${exactOld.after}`);
  if (!REAL) check('quoted words: adding the word lists sends nothing to Ollama', requests() - beforeOld === 2, `${requests() - beforeOld} requests, 2 of them the searches`);

  const exactAsk = await askInPanel('Which oil does the truck take? "0W-20"');
  check('ask: quoted words limit what the model is given to the sections that have them',
    !exactAsk.error && exactAsk.known.length === 1 && exactAsk.known[0] === 'Car Maintenance › Car Maintenance > Oil change' && exactAsk.rows === 1,
    `${exactAsk.error || exactAsk.note} | given: ${exactAsk.known.join('; ')} | ${exactAsk.rows} rows`);
  const exactNoAsk = await askInPanel('What is "zzzqqq" about?');
  check('ask: when no section has the quoted word, that is said instead of an answer',
    exactNoAsk.error === 'No section of your notes contains “zzzqqq”, so there is nothing to answer from.' && !exactNoAsk.text, exactNoAsk.error || exactNoAsk.text.slice(0, 80));
  await typed('oil "0W-20"');
  await shot('exact-search');
  await app.run(`const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view; view.inputEl.value = ''; await view.search(); return true;`);

  // ------------------------------------------------------------ the settings page
  const page = await app.run(`
    const p = ${P}; const saved = { ...p.settings };
    app.setting.open(); app.setting.openTabById('${ID}');
    await sleep(400);
    let el = app.setting.activeTab.containerEl;
    const names = [...el.querySelectorAll('.setting-item-name')].map((n) => n.innerText);
    [...el.querySelectorAll('button')].find((b) => b.innerText === 'Test').click();
    await sleep(1000);
    // Obsidian shows a notice in whichever of its documents is active, which is not always this one.
    const notices = [...activeDocument.querySelectorAll('.notice'), ...document.querySelectorAll('.notice')].map((n) => n.innerText);
    const notice = notices.find((t) => /Ollama answered in/.test(t)) || 'notices shown: ' + JSON.stringify(notices);
    const pick = el.querySelector('select');
    pick.value = 'nomic-embed-text'; pick.dispatchEvent(new Event('change'));
    await sleep(400);
    const preset = { model: p.settings.model, query: p.settings.queryPrefix, document: p.settings.documentPrefix };
    Object.assign(p.settings, saved); await p.saveSettings(); app.setting.activeTab.display();
    await sleep(600);
    el = app.setting.activeTab.containerEl;
    // Obsidian keeps a second, hidden copy of every dropdown, so find this one by its row.
    const row = [...el.querySelectorAll('.setting-item')].find((item) => item.querySelector('.setting-item-name')?.innerText === 'Answer model');
    const models = row.querySelector('select');
    const installed = [...models.options].map((o) => o.value);
    models.value = installed[installed.length - 1]; models.dispatchEvent(new Event('change'));
    await sleep(200);
    const picked = p.settings.answerModel;
    const keepRow = [...el.querySelectorAll('.setting-item')].find((item) => item.querySelector('.setting-item-name')?.innerText === 'Keep the answer model loaded');
    const keep = keepRow.querySelector('select');
    const keeps = { shown: keep.value, choices: [...keep.options].map((o) => o.textContent) };
    keep.value = '1m'; keep.dispatchEvent(new Event('change'));
    await sleep(200);
    keeps.picked = p.settings.answerKeep;
    Object.assign(p.settings, saved); await p.saveSettings(); app.setting.activeTab.display();
    await sleep(200);
    return { names, notice, preset, installed, picked, keeps, indexed: p.indexer.indexed() };`);
  check('settings page shows every setting',
    page.names.length === 19 && page.names.includes('Embedding model') && page.names.includes('Answer model')
    && page.names.includes('Related notes') && page.names.includes('Follow-up questions') && page.names.includes('Keep the answer model loaded'), `${page.names.length} rows`);
  check('settings: how long the answer model stays loaded can be chosen, 5 minutes to start with',
    page.keeps.shown === '5m' && page.keeps.choices.length === 7 && page.keeps.picked === '1m', JSON.stringify(page.keeps));
  check('settings: the answer model can be picked from what Ollama has installed',
    page.installed.length > 1 && !page.installed.some((name) => /embed/.test(name)) && page.picked === page.installed[page.installed.length - 1]
    && (REAL || page.installed.join() === ',another-model:7b,stub-chat:latest'), page.installed.join(', '));
  check('settings: Test button reports what Ollama answered', /Ollama answered in \d+ ms: .+, \d+ numbers per text\./.test(page.notice || ''), page.notice);
  check('settings: picking a known model fills in its prefixes',
    page.preset.model === 'nomic-embed-text' && page.preset.query === 'search_query: ' && page.preset.document === 'search_document: ' && page.indexed === 13,
    JSON.stringify(page.preset));
  await shot('after-clicking-a-result');
  await app.run(`app.setting.close();`);

  // ------------------------------------------------------------ restart: index is kept
  const beforeRestart = requests();
  await app.close();
  app = await launch({ runDir: RUN_DIR });
  await ready();
  await app.waitFor(`return ${P} && ${P}.ready === true;`, 'plugin start after restart');
  await sleep(1500);
  const again = await app.run(`
    const p = ${P};
    return { indexed: p.indexer.indexed(), waiting: p.indexer.waiting(), running: p.indexer.running, url: p.settings.desktopUrl };`);
  check('after a restart the index is still there', again.indexed === 13 && again.waiting === 0, JSON.stringify(again));
  const restored = await app.run(`
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0]?.view;
    const until = Date.now() + 8000;
    while (Date.now() < until && !view?.resultsEl?.querySelector('.lns-heading')) await sleep(100);
    return { head: view?.resultsEl?.querySelector('.lns-heading')?.innerText || '', rows: view?.resultsEl?.querySelectorAll('.lns-result').length || 0, active: app.workspace.getActiveFile()?.basename };`);
  check('after a restart the related list is there without being asked for',
    restored.head === `Related to ${restored.active}` && restored.rows === 10, `${restored.head} (${restored.rows} rows)`);
  if (!REAL) check('after a restart nothing is embedded again', requests() === beforeRestart, `${requests() - beforeRestart} new requests`);

  const entered = await app.run(`
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    await app.workspace.revealLeaf(view.leaf);
    view.inputEl.focus();
    view.inputEl.value = ${JSON.stringify(query)};
    view.inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const until = Date.now() + 10000;
    const searched = () => !view.resultsEl.querySelector('.lns-heading') && view.resultsEl.querySelector('.lns-result');
    while (Date.now() < until && !searched()) await sleep(50);
    return { searched: !!searched(), focused: document.activeElement === view.inputEl, hint: view.inputEl.getAttribute('enterkeyhint') };`);
  check('Enter in the search box searches, and on a computer the cursor stays in the box',
    entered.searched && entered.focused && entered.hint === 'search', JSON.stringify(entered));

  // ------------------------------------------------------------ phone layout
  await app.run(`
    const p = ${P};
    p.settings.mobileUrl = p.settings.desktopUrl; p.settings.desktopUrl = 'http://127.0.0.1:9';
    await p.saveSettings();
    window.setTimeout(() => app.emulateMobile(true), 50);`);
  await sleep(3000);
  await app.attach();
  await ready();
  await app.waitFor(`return ${P} && ${P}.ready === true;`, 'plugin start in phone mode');
  const phone = await app.run(`
    const p = ${P};
    const mobile = app.isMobile === true && document.body.classList.contains('is-mobile');
    const hits = await p.search(${JSON.stringify(query)});
    await app.commands.executeCommandById('${ID}:open');
    await sleep(500);
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    view.inputEl.value = ${JSON.stringify(query)};
    view.inputEl.dispatchEvent(new Event('input'));
    const until = Date.now() + 10000;
    while (Date.now() < until && !view.resultsEl.querySelector('.lns-result')) await sleep(100);
    return { mobile, url: p.baseUrl(), top: hits[0] && hits[0].path, rows: view.resultsEl.querySelectorAll('.lns-result').length, indexed: p.indexer.indexed() };`);
  check('phone mode: plugin loads and uses the phone address', phone.mobile && phone.url === OLLAMA_URL && phone.top === 'Smoked Brisket.md' && phone.rows > 0, JSON.stringify(phone));
  const phoneEnter = await app.run(`
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    view.inputEl.focus();
    const had = document.activeElement === view.inputEl;
    view.inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await sleep(400);
    return { had, focused: document.activeElement === view.inputEl, rows: view.resultsEl.querySelectorAll('.lns-result').length };`);
  check('phone mode: Enter in the search box puts the keyboard away and leaves the results',
    phoneEnter.had && !phoneEnter.focused && phoneEnter.rows > 0, JSON.stringify(phoneEnter));
  const phoneQuoted = await app.run(`
    const p = ${P};
    const kept = [...p.indexer.records.values()].filter((r) => r.n).every((r) => r.w instanceof Uint32Array && r.w.length > 0);
    const hits = await p.search('which oil “0W-20”');
    return { kept, hits: hits.map((hit) => hit.path), read: p.exactStats.read };`);
  check('phone mode: quoted words work with the curly quotes a phone types, from the saved word lists',
    phoneQuoted.kept && phoneQuoted.hits.join() === 'Car Maintenance.md' && phoneQuoted.read === 1, JSON.stringify(phoneQuoted));
  await shot('phone-layout');
  // A phone cannot stream, so make the stand-in refuse the same way and check the other route.
  if (!REAL) await app.run(`await fetch(${P}.baseUrl() + '/stub/refuse-origin', { method: 'POST', body: JSON.stringify({ on: true }) });`);
  const phoneAsk = await askInPanel(REAL ? 'How long should the brisket rest after cooking?' : 'brisket rest cooler probe');
  const whole = await app.run(`return ${P}.noStream === true;`);
  check('phone mode: Ask gives an answer with citations',
    !phoneAsk.error && phoneAsk.cites.length > 0 && phoneAsk.sources.length > 0 && /^Read \d+ sections/.test(phoneAsk.note) && (REAL || whole),
    `${phoneAsk.note} | ${phoneAsk.error || phoneAsk.text.slice(0, 120).replace(/\n+/g, ' ')}`);
  const phoneMore = await followInPanel(REAL ? 'And at what temperature do I take it off the grill?' : 'engine oil quarts drain plug', { button: true });
  check('phone mode: a follow-up question is answered too',
    !phoneMore.error && phoneMore.turns === 2 && phoneMore.follow && !phoneMore.focused && (REAL ? /203/.test(phoneMore.text) : phoneMore.text.includes('This is question 2')),
    `${phoneMore.note} | ${phoneMore.error || phoneMore.text.slice(0, 120).replace(/\n+/g, ' ')}`);
  await shot('phone-answer');
  const phoneRelated = await app.run(`
    const view = app.workspace.getLeavesOfType('local-note-search-view')[0].view;
    const out = { before: app.workspace.getActiveFile()?.basename || null };
    await app.commands.executeCommandById('${ID}:related');
    await sleep(600);
    out.nothingOpen = view.resultsEl.innerText.trim();
    await app.workspace.getLeaf(false).openFile(app.vault.getAbstractFileByPath('Tomato Garden.md'));
    await sleep(600);
    await app.commands.executeCommandById('${ID}:related');
    const until = Date.now() + 8000;
    const gap = () => Math.round(view.resultsEl.getBoundingClientRect().top - view.scrollEl.getBoundingClientRect().top);
    while (Date.now() < until && !(view.resultsEl.querySelector('.lns-heading') && Math.abs(gap()) <= 2)) await sleep(100);
    const shape = view.contentEl.getBoundingClientRect();
    return { ...out, head: view.resultsEl.querySelector('.lns-heading')?.innerText || '', rows: view.resultsEl.querySelectorAll('.lns-result').length,
             text: view.resultsEl.innerText.slice(0, 80), due: view.relatedDue, size: Math.round(shape.width) + 'x' + Math.round(shape.height),
             answerOpen: view.answerEl.childElementCount > 0,
             gap: gap(), scrolled: Math.round(view.scrollEl.scrollTop), room: view.scrollEl.scrollHeight - view.scrollEl.clientHeight,
             focused: document.activeElement === view.inputEl };`);
  check('phone mode: with no note open the panel says what to do',
    phoneRelated.before !== null || phoneRelated.nothingOpen === 'Open a note to see the notes related to it.', `open: ${phoneRelated.before}, panel: ${phoneRelated.nothingOpen.slice(0, 60)}`);
  check('phone mode: related notes show without bringing up the keyboard',
    phoneRelated.head === 'Related to Tomato Garden' && phoneRelated.rows === 10 && !phoneRelated.focused,
    `${phoneRelated.head} (${phoneRelated.rows} rows) ${phoneRelated.head ? '' : JSON.stringify(phoneRelated)}`);
  check('phone mode: the related list is brought into view past an answer that is still open',
    phoneRelated.answerOpen && Math.abs(phoneRelated.gap) <= 2, `answer open: ${phoneRelated.answerOpen}, list is ${phoneRelated.gap}px from the top, scrolled ${phoneRelated.scrolled} of ${phoneRelated.room}`);
  await sleep(600);
  await shot('phone-related');
  if (!REAL) {
    const halted = await askInPanel('SLOWSLOW brisket rest cooler probe', { stopAfter: 400 });
    check('phone mode: Stop does not wait for an answer that comes in one piece',
      halted.note === 'Stopped.' && halted.after === 'Ask' && halted.ms < 1500 && !halted.text, `${halted.note} after ${halted.ms} ms`);
  }
} catch (e) {
  failures++;
  console.log(`FAIL  test run aborted: ${e.message}`);
} finally {
  await app.close();
}
console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
