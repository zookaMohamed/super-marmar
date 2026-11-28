// Smoke test for Super Marmar: Rainbow Rescue (no dependencies).
//   node tests/smoke.mjs
// Extracts the inline <script> from index.html, runs it in a vm sandbox with a
// stub DOM/canvas, then drives the whole story from the start screen to the win
// screen and back, checks Skip, and checks every scene text line.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
if (scripts.length !== 1) throw new Error('expected exactly one inline <script>, found ' + scripts.length);
const SOURCE = scripts[0];

let failures = 0, passes = 0;
function check(cond, msg) {
  if (cond) passes++;
  else { failures++; console.error('  FAIL: ' + msg); }
}
function section(name) { console.log('\n# ' + name); }

// ---------- node --check on the extracted script ----------
section('syntax');
{
  const dir = mkdtempSync(join(tmpdir(), 'marmar-'));
  const file = join(dir, 'game.js');
  writeFileSync(file, SOURCE);
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  check(r.status === 0, 'node --check failed:\n' + r.stderr);
  console.log('  node --check: ' + (r.status === 0 ? 'ok' : 'FAILED'));
}

// ---------- fake browser ----------
const CHAR_W = 0.55;   // measureText approximation: width ≈ 0.55 * fontSize * chars
function fontSize(font) { const m = /(\d+(?:\.\d+)?)px/.exec(font || ''); return m ? +m[1] : 10; }
function approxWidth(text, size) { return CHAR_W * size * [...text].length; }

function makeCtx() {
  const props = { font: '10px sans-serif', globalAlpha: 1 };
  const special = {
    measureText: (t) => ({ width: approxWidth(String(t), fontSize(props.font)) }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
  };
  return new Proxy({}, {
    get(_, k) {
      if (k in special) return special[k];
      if (k in props) return props[k];
      return () => {};           // every other ctx method is a no-op
    },
    set(_, k, v) { props[k] = v; return true; },
  });
}

function makeTarget(extra = {}) {
  const listeners = {};
  return Object.assign({
    listeners,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener() {},
    dispatch(type, ev) { (listeners[type] || []).forEach(fn => fn(ev)); },
  }, extra);
}

function boot() {
  let now = 0;
  let rafQueue = [];
  const ctx = makeCtx();
  // canvas shown at half size (400x240 CSS) with a 4px border, at page offset (10, 20)
  const canvas = makeTarget({
    width: 800, height: 480,
    clientLeft: 4, clientTop: 4, clientWidth: 400, clientHeight: 240,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 408, height: 248 }),
  });
  const buttons = ['left', 'right', 'mute', 'jump'].map(control => makeTarget({
    dataset: { control },
    classList: { add() {}, remove() {} },
    setPointerCapture() {},
  }));
  const document = {
    getElementById: (id) => (id === 'game' ? canvas : null),
    querySelectorAll: (sel) => (sel === '[data-control]' ? buttons : []),
  };
  const win = makeTarget();
  const sandbox = {
    document, console, Math, Date, JSON,
    performance: { now: () => now },
    requestAnimationFrame: (fn) => { rafQueue.push(fn); return rafQueue.length; },
    setTimeout: () => 0, clearTimeout() {},
  };
  Object.assign(win, sandbox);
  sandbox.window = win;
  sandbox.addEventListener = win.addEventListener;
  const context = vm.createContext(sandbox);
  vm.runInContext(SOURCE, context, { filename: 'index.html#script' });
  const game = win.__game;
  if (!game) throw new Error('window.__game hook missing');

  const api = {
    game, canvas, buttons, win,
    frame(n = 1) {
      for (let i = 0; i < n; i++) {
        now += 1000 / 60;
        const q = rafQueue; rafQueue = [];
        q.forEach(fn => fn(now));
      }
    },
    key(code) {
      const ev = { code, repeat: false, preventDefault() {} };
      win.dispatch('keydown', ev);
      win.dispatch('keyup', ev);
    },
    tapCanvas(x, y) {   // x, y in canvas (800x480) coordinates → client coords
      const ev = { clientX: 10 + 4 + x / 2, clientY: 20 + 4 + y / 2, pointerId: 1, preventDefault() {} };
      canvas.dispatch('pointerdown', ev);
    },
    pressJumpButton() {
      const b = buttons.find(b => b.dataset.control === 'jump');
      const ev = { pointerId: 2, preventDefault() {} };
      b.dispatch('pointerdown', ev);
      b.dispatch('pointerup', ev);
    },
    label() {
      const g = game;
      if (g.state === 'scene') return 'scene:' + g.scene.id;
      if (g.state === 'playing' || g.state === 'levelcomplete') return g.state + ':' + g.levelIndex;
      return g.state;
    },
    teleportToGoal() {
      const g = game.level.goal, p = game.player;
      p.x = g.x + 8; p.y = g.y + 8; p.vx = 0; p.vy = 0; p.invuln = 60;
    },
  };
  return api;
}

const FPS_MS = 1000 / 60;
const framesFor = (ms) => Math.ceil(ms / FPS_MS) + 2;

// ---------- full playthrough ----------
section('full story playthrough');
{
  const t = boot();
  const seen = [];
  const note = () => { const l = t.label(); if (seen[seen.length - 1] !== l) seen.push(l); };
  t.frame(3); note();
  check(t.game.state === 'start', 'starts on the start screen');
  t.key('Enter'); t.frame(); note();

  let guard = 0;
  while (t.game.state !== 'win' && guard++ < 20000) {
    const s = t.game.state;
    if (s === 'scene') {
      t.key('Enter');                   // ignored while locked; then completes typing / advances
      t.frame();
    } else if (s === 'playing') {
      t.frame(5);                        // play a few real frames
      t.teleportToGoal();
      t.frame();
    } else if (s === 'levelcomplete') {
      t.key('Enter'); t.frame();
    } else {
      throw new Error('unexpected state ' + s);
    }
    note();
  }
  t.frame(10); note();
  const expected = [
    'start', 'scene:opening',
    'playing:0', 'scene:w1_end', 'levelcomplete:0',
    'playing:1', 'scene:w2_end', 'levelcomplete:1',
    'scene:w3_intro', 'playing:2', 'scene:w3_end', 'levelcomplete:2',
    'playing:3', 'scene:w4_end', 'levelcomplete:3',
    'scene:interlude', 'scene:w5_intro', 'playing:4', 'scene:w5_end', 'levelcomplete:4',
    'scene:finale', 'win',
  ];
  check(JSON.stringify(seen) === JSON.stringify(expected),
    'state sequence\n    got:      ' + seen.join(' → ') + '\n    expected: ' + expected.join(' → '));
  console.log('  ' + seen.join(' → '));
  check(t.game.totalScore >= 0, 'score kept');

  // win screen is locked for LOCK_SCREEN_MS, then Enter restarts
  t.key('Enter'); t.frame();
  check(t.label() === 'win', 'Enter right after the win screen appears is ignored (got ' + t.label() + ')');
  t.frame(framesFor(t.game.LOCK_SCREEN_MS));
  t.key('Enter'); t.frame(3);
  check(t.label() === 'playing:0', 'Enter after the lock restarts in world 1 (got ' + t.label() + ')');
}

// ---------- input lock ----------
section('input lock');
{
  const t = boot();
  t.frame(); t.key('Enter'); t.key('Escape'); t.frame();
  check(t.label() === 'playing:0', 'in world 1');
  // a child mashing Jump on reaching the goal doesn't skip Kitty's note
  t.teleportToGoal(); t.frame();
  check(t.label() === 'scene:w1_end', 'goal starts end scene');
  for (let i = 0; i < 5; i++) { t.key('Space'); t.pressJumpButton(); t.tapCanvas(400, 200); t.frame(); }
  check(t.game.scene.idx === 0 && t.game.scene.shown < 20, 'mashing during the scene lock does nothing (idx ' + t.game.scene.idx + ')');
  t.frame(framesFor(t.game.LOCK_SCENE_MS));
  t.key('Space');
  check(t.game.scene.idx === 0 && t.game.inputLocked === false, 'after the lock, first press finishes typing');
  // Esc is never locked
  t.key('Escape'); t.frame();
  check(t.label() === 'levelcomplete:0', 'Esc skips to results');
  for (let i = 0; i < 10; i++) { t.key('Enter'); t.pressJumpButton(); t.frame(); }
  check(t.label() === 'levelcomplete:0', 'results screen ignores presses during its lock');
  t.frame(framesFor(t.game.LOCK_SCREEN_MS));
  t.key('Enter'); t.frame();
  check(t.label() === 'playing:1', 'results → world 2 after the lock (got ' + t.label() + ')');
}

// ---------- typing: first press completes, second advances ----------
section('typing + advance');
{
  const t = boot();
  t.frame(); t.key('Enter'); t.frame(framesFor(t.game.LOCK_SCENE_MS));
  check(t.game.scene && t.game.scene.id === 'opening' && t.game.scene.idx === 0, 'opening scene on page 0');
  const len = t.game.SCENES.opening.pages[0].caption.length;
  check(t.game.scene.shown < len, 'caption still typing before the first press');
  t.key('Enter');
  const s1 = t.game.scene;
  check(s1.idx === 0 && s1.shown === len, 'first press finishes typing, stays on page');
  t.key('Enter');
  check(t.game.scene.idx === 1 && t.game.scene.shown === 0, 'second press advances to page 1');
  // the on-screen Jump button and a canvas tap (outside Skip) also advance
  t.frame(200);
  t.pressJumpButton();
  check(t.game.scene.idx === 2, 'touch Jump button advances (idx ' + t.game.scene.idx + ')');
  t.frame(200);
  t.tapCanvas(400, 240);
  check(t.game.scene.idx === 3, 'canvas tap advances (idx ' + t.game.scene.idx + ')');
  // key repeat never advances
  t.frame(200);
  t.win.dispatch('keydown', { code: 'Space', repeat: true, preventDefault() {} });
  check(t.game.scene.idx === 3, 'held-key repeat does not advance');
}

// ---------- skip ----------
section('skip');
{
  const t = boot();
  t.frame(); t.key('Enter'); t.frame();
  check(t.game.state === 'scene', 'in opening scene');
  t.key('Escape'); t.frame();
  check(t.label() === 'playing:0', 'Esc skips the opening into world 1 (got ' + t.label() + ')');

  // tap the Skip box (through CSS scaling + border) on the world 1 end scene
  t.teleportToGoal(); t.frame();
  check(t.label() === 'scene:w1_end', 'goal starts the world 1 end scene (got ' + t.label() + ')');
  const sb = t.game.SKIP_BOX;
  check(sb.w >= 110 && sb.h >= 40, 'Skip box is at least 110x40');
  t.tapCanvas(sb.x + sb.w / 2, sb.y + sb.h / 2); t.frame();
  check(t.label() === 'levelcomplete:0', 'tapping Skip box skips to results (got ' + t.label() + ')');

  // skip chain: jump to world 4 results, skip both interlude & intro
  const t2 = boot();
  t2.frame(); t2.key('Enter'); t2.key('Escape'); t2.frame();
  for (let w = 0; w < 4; w++) {
    while (t2.game.state === 'scene') { t2.key('Escape'); t2.frame(); }
    t2.teleportToGoal(); t2.frame();
    t2.key('Escape'); t2.frame();
    check(t2.label() === 'levelcomplete:' + w, 'skip end scene of world ' + (w + 1) + ' (got ' + t2.label() + ')');
    t2.frame(framesFor(t2.game.LOCK_SCREEN_MS));
    t2.key('Enter'); t2.frame();
  }
  check(t2.label() === 'scene:interlude', 'interlude after Starry Night (got ' + t2.label() + ')');
  t2.key('Escape'); t2.frame();
  check(t2.label() === 'scene:w5_intro', 'castle intro after interlude (got ' + t2.label() + ')');
  t2.key('Escape'); t2.frame();
  check(t2.label() === 'playing:4', 'castle playable (got ' + t2.label() + ')');
}

// ---------- gameplay rules unchanged ----------
section('gloomies, hearts, music');
{
  const t = boot();
  t.frame(); t.key('Enter'); t.key('Escape'); t.frame(130);
  const p = t.game.player, e = t.game.level.enemies[0];
  // side touch costs a heart
  p.invuln = 0; p.x = e.x - p.w + 6; p.y = e.y; p.vy = 0;
  const hearts = p.hearts;
  t.frame();
  check(p.hearts === hearts - 1, 'side touch costs one heart');
  // stomp bops it (alive → false) and the happy cloud animates
  const e2 = t.game.level.enemies[1];
  p.invuln = 0; p.x = e2.x + 2; p.y = e2.y - p.h + 6; p.vy = 6;
  t.frame();
  check(!e2.alive && e2.pop > 0, 'stomp bops the gloomie');
  t.frame(60);
  check(e2.pop === 0, 'happy cloud finishes');
  // last heart lost: hearts refill to 3, no game over
  p.hearts = 1; p.invuln = 0; p.y = 480 + 200; p.vy = 0;
  t.frame();
  check(p.hearts === 3 && t.game.state === 'playing', 'out of hearts refills to 3, still playing (hearts ' + p.hearts + ', ' + t.game.state + ')');
  // M toggles music, key repeat doesn't
  const m0 = t.game.musicOn;
  t.key('KeyM');
  check(t.game.musicOn === !m0, 'M toggles music');
  t.win.dispatch('keydown', { code: 'KeyM', repeat: true, preventDefault() {} });
  check(t.game.musicOn === !m0, 'held M does not re-toggle');
  t.key('KeyM');
  check(t.game.musicOn === m0, 'M toggles back');
}

// ---------- level data & physics untouched ----------
section('levels + physics identical to main');
{
  const r = spawnSync('git', ['show', 'main:index.html'], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) {
    console.log('  (skipped: git show main:index.html unavailable)');
  } else {
    const orig = r.stdout;
    const block = (src, start, end) => {
      const i = src.indexOf(start);
      if (i < 0) return null;
      const j = src.indexOf(end, i);
      return src.slice(i, j + end.length);
    };
    const same = (label, a, b) => check(a !== null && a === b, label + ' differs from main');
    same('LEVELS', block(orig, 'const LEVELS = [', '\n];'), block(html, 'const LEVELS = [', '\n];'));
    same('physics constants', block(orig, 'const GRAVITY', 'const STOMP_BOUNCE = -11;'), block(html, 'const GRAVITY', 'const STOMP_BOUNCE = -11;'));
    same('tile constants', block(orig, 'const VIEW_W', 'const GROUND_TOP = 10;'), block(html, 'const VIEW_W', 'const GROUND_TOP = 10;'));
    for (const fn of ['buildLevel', 'solidAt', 'resolveAxis', 'updateMovers', 'collideMovers', 'hurt', 'cameraX']) {
      same('function ' + fn, block(orig, 'function ' + fn + '(', '\n}\n'), block(html, 'function ' + fn + '(', '\n}\n'));
    }
    console.log('  LEVELS, constants and physics functions match main');
  }
}

// ---------- text rules ----------
section('on-screen text');
{
  const t = boot();
  const { SCENES, SCENE_LAYOUT, CHARS, WORLDS, UI_TEXT, VIEW_W } = t.game;
  const words = (s) => s.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
  const BANNED = /\b(bad|naughty|evil|stupid|dumb|hate)\b/i;
  const STORYBOOKS = ['opening', 'finale'];   // only these may exceed 4 boxes (picture pages)
  let lines = 0;
  const checkLine = (where, ln, size, width) => {
    lines++;
    const n = words(ln), w = approxWidth(ln, size);
    check(n <= 12, `${where}: ${n} words: "${ln}"`);
    check(w <= width, `${where}: ${w.toFixed(0)}px > ${width}px: "${ln}"`);
    check(!BANNED.test(ln), `${where}: unkind word: "${ln}"`);
  };
  for (const [id, sc] of Object.entries(SCENES)) {
    const talk = sc.pages.filter(p => p.kind !== 'book').length;
    const boxes = STORYBOOKS.includes(id) ? talk : sc.pages.length;
    check(boxes <= 4, `${id}: ${boxes} text boxes (max 4${STORYBOOKS.includes(id) ? ', captions exempt' : ', captions included'})`);
    check(sc.pages.length > 0, `${id}: has pages`);
    sc.pages.forEach((p, i) => {
      const L = SCENE_LAYOUT[p.kind];
      check(!!L, `${id}[${i}]: unknown kind ${p.kind}`);
      if (!L) return;
      check(p.kind === 'book' || L.size >= 24, `${id}[${i}]: dialogue font ${L.size}px < 24px`);
      const text = p.kind === 'book' ? p.caption : p.text;
      check(typeof text === 'string' && text.length > 0, `${id}[${i}]: has text`);
      const ls = text.split('\n');
      check(ls.length <= L.maxLines, `${id}[${i}]: ${ls.length} lines (max ${L.maxLines})`);
      ls.forEach(ln => checkLine(`${id}[${i}]`, ln, L.size, L.width));
      if (p.kind === 'talk') {
        const who = Array.isArray(p.who) ? p.who : [p.who];
        who.forEach(w => check(!!CHARS[w], `${id}[${i}]: unknown speaker ${w}`));
      }
      (p.cast || sc.cast || []).forEach(c => check(!!CHARS[c.who], `${id}[${i}]: unknown cast ${c.who}`));
    });
  }
  WORLDS.forEach((w, i) => {
    checkLine(`WORLDS[${i}].banner`, w.banner + ' 💖', 22, VIEW_W - 80);
    checkLine(`WORLDS[${i}].cheer`, w.cheer, 22, VIEW_W - 40);
    if (w.ribbon) checkLine(`WORLDS[${i}].ribbon`, UI_TEXT.ribbonFound[0].replace('{name}', w.ribbon.name), 24, VIEW_W - 160);
    check(!!w.ribbon || !!w.final, `WORLDS[${i}]: has a ribbon (or is the final world)`);
  });
  for (const [k, [text, size]] of Object.entries(UI_TEXT)) checkLine(`UI_TEXT.${k}`, text, size, VIEW_W - 40);
  check(UI_TEXT.gudetama[1] >= 18, 'Gudetama line ≥ 18px');
  console.log('  checked ' + lines + ' lines (' + Object.keys(SCENES).length + ' scenes, banners, menus)');
}

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
