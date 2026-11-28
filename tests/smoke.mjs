// Smoke test for Super Marmar: Rainbow Rescue (no dependencies).
//   node tests/smoke.mjs
// Extracts the inline <script> from index.html, runs it in a vm sandbox with a
// stub DOM/canvas, then drives the whole story from the start screen to the win
// screen and back, checks Skip, checks every scene text line, and checks the
// sprite art: manifest ↔ files, pose mapping, loading, and the no-art fallback.
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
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

function makeCtx(calls) {
  const props = { font: '10px sans-serif', globalAlpha: 1 };
  const special = {
    setTransform: (...a) => calls.push(['setTransform', ...a]),
    scale: (...a) => calls.push(['scale', ...a]),
    drawImage: (img, ...a) => calls.push(['drawImage', img && img.src, ...a]),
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

// Image stub. boot({ art }) decides what the sprite requests do once the game
// script has run (i.e. asynchronously, after every src was set):
//   'load'    → each image whose file exists on disk loads (size from its PNG header)
//   'error'   → every image fails
//   'pending' → nothing ever settles (exercises the loading timeout)
const SPRITE_ROOT = join(root, 'assets', 'sprites');
const MANIFEST = JSON.parse(readFileSync(join(SPRITE_ROOT, 'manifest.json'), 'utf8'));
function pngSize(file) {
  const b = readFileSync(file);
  if (b.toString('latin1', 1, 4) !== 'PNG') return null;
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}
function makeImageClass(images) {
  return class FakeImage {
    constructor() { this.complete = false; this.naturalWidth = 0; this.naturalHeight = 0; this.onload = null; this.onerror = null; images.push(this); }
    set src(v) { this._src = String(v); }
    get src() { return this._src; }
  };
}
function settleImages(images, mode) {
  for (const img of images) {
    if (mode === 'pending') continue;
    const file = join(root, img.src);
    const size = mode === 'load' && existsSync(file) ? pngSize(file) : null;
    img.complete = true;
    if (size) { img.naturalWidth = img.width = size.w; img.naturalHeight = img.height = size.h; img.onload && img.onload(); }
    else img.onerror && img.onerror();
  }
}

// canvas shown at `cssW` CSS px wide (default: half size, 400x240) with a 4px
// border, at page offset (10, 20); dpr = window.devicePixelRatio
function boot({ art = 'load', cssW = 400, dpr } = {}) {
  let now = 0;
  const images = [];
  const calls = [];
  let rafQueue = [];
  const ctx = makeCtx(calls);
  const cssH = cssW * 480 / 800;
  const canvas = makeTarget({
    width: 800, height: 480, style: {},
    clientLeft: 4, clientTop: 4, clientWidth: cssW, clientHeight: cssH,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: cssW + 8, height: cssH + 8 }),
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
    Image: makeImageClass(images),
  };
  Object.assign(win, sandbox);
  if (dpr) win.devicePixelRatio = dpr;
  sandbox.window = win;
  sandbox.addEventListener = win.addEventListener;
  const context = vm.createContext(sandbox);
  vm.runInContext(SOURCE, context, { filename: 'index.html#script' });
  const game = win.__game;
  if (!game) throw new Error('window.__game hook missing');
  settleImages(images, art);

  const api = {
    game, canvas, buttons, win, images, calls,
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
      const k = cssW / 800;
      const ev = { clientX: 10 + 4 + x * k, clientY: 20 + 4 + y * k, pointerId: 1, preventDefault() {} };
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
// Drives start → every scene/world → win; returns the list of states seen.
function playToWin(t) {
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
  return seen;
}
const EXPECTED_STORY = [
  'start', 'scene:opening',
  'playing:0', 'scene:w1_end', 'levelcomplete:0',
  'playing:1', 'scene:w2_end', 'levelcomplete:1',
  'scene:w3_intro', 'playing:2', 'scene:w3_end', 'levelcomplete:2',
  'playing:3', 'scene:w4_end', 'levelcomplete:3',
  'scene:interlude', 'scene:w5_intro', 'playing:4', 'scene:w5_end', 'levelcomplete:4',
  'scene:finale', 'win',
];
section('full story playthrough');
{
  const t = boot();
  const seen = playToWin(t);
  const expected = EXPECTED_STORY;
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

// ---------- sprite art ----------
section('sprite manifest + files');
{
  const t = boot();
  const { SPRITE_MANIFEST } = t.game;
  const embedded = Object.keys(SPRITE_MANIFEST), onDisk = Object.keys(MANIFEST);
  check(embedded.length === onDisk.length && onDisk.every(k => k in SPRITE_MANIFEST),
    'embedded SPRITE_MANIFEST has the same sprites as manifest.json');
  for (const [name, m] of Object.entries(MANIFEST)) {
    const e = SPRITE_MANIFEST[name];
    check(m.file === name + '.png', `${name}: file is ${name}.png`);
    check(!!e && e[0] === m.w && e[1] === m.h && e[2] === m.facing, `${name}: embedded size/facing matches manifest.json`);
    const file = join(SPRITE_ROOT, m.file);
    check(existsSync(file), `${name}: ${m.file} exists`);
    if (existsSync(file)) {
      const size = pngSize(file);
      check(size && size.w === m.w && size.h === m.h, `${name}: PNG is ${m.w}x${m.h} (got ${size && size.w + 'x' + size.h})`);
    }
  }
  check(t.images.length === onDisk.length, `every sprite is requested once (${t.images.length}/${onDisk.length})`);
  check(t.images.every(img => /^assets\/sprites\/[a-z]+_[a-z]+\.png$/.test(img.src)), 'sprites load from relative assets/sprites/ paths');
  console.log('  ' + onDisk.length + ' sprites: manifest, files and PNG sizes agree');
}

// Every (character, pose) the game can ask for.
function usedPoses(game) {
  const { SCENES, WORLDS } = game;
  const used = new Map();   // "who:pose" → where
  const add = (who, pose, where) => { const k = who + ':' + (pose || 'idle'); if (!used.has(k)) used.set(k, where); };
  for (const [id, sc] of Object.entries(SCENES)) {
    (sc.cast || []).forEach(c => add(c.who, c.pose, id));
    sc.pages.forEach((p, i) => {
      (p.cast || []).forEach(c => add(c.who, c.pose, `${id}[${i}]`));
      if (p.kind === 'talk') (Array.isArray(p.who) ? p.who : [p.who]).forEach(w => add(w, p.pose, `${id}[${i}] portrait`));
    });
  }
  WORLDS.forEach((w, i) => w.friends.forEach(f => {
    add(f, 'idle', `WORLDS[${i}] goal`);
    add(f, w.final ? 'worried' : 'happy', `WORLDS[${i}] results`);
  }));
  // menus (drawStartScreen / drawLevelComplete / drawWin) and the player
  [['marmar','happy'], ['hellokitty','wave'], ['marmar','cheer'], ['kuromi','happy'], ['hellokitty','happy'],
   ['gudetama','sleep'], ['marmar','idle'], ['marmar','side'], ['marmar','jump'], ['marmar','float']]
    .forEach(([w, p]) => add(w, p, 'menus/player'));
  return used;
}

section('pose mapping + loaded art');
{
  const t = boot();
  t.frame(2);
  const { CHAR_POSES, SPRITE_MANIFEST, CHARS, charArtFrame } = t.game;
  check(t.game.artLoad.loaded === Object.keys(SPRITE_MANIFEST).length && t.game.artLoad.failed === 0, 'all sprites loaded');
  for (const name of Object.keys(CHARS)) {
    const poses = CHAR_POSES[name];
    check(!!poses && !!poses.default, `${name}: has a default sprite`);
    for (const [pose, sprite] of Object.entries(poses || {})) {
      check(sprite in SPRITE_MANIFEST, `${name}.${pose}: unknown sprite ${sprite}`);
      check(sprite.startsWith(name + '_'), `${name}.${pose}: uses another character's sprite ${sprite}`);
    }
  }
  const used = usedPoses(t.game);
  for (const [k, where] of used) {
    const [who, pose] = k.split(':');
    const sprite = CHAR_POSES[who] && CHAR_POSES[who][pose];
    check(!!sprite, `${k} (${where}): no explicit sprite chosen in CHAR_POSES`);
    const f = charArtFrame(who, pose);
    check(!!f && f.img.src === 'assets/sprites/' + sprite + '.png' && f.sw > 0,
      `${k} (${where}): resolves to loaded ${sprite} (got ${f ? f.img.src : 'fallback'})`);
  }
  console.log('  ' + used.size + ' (character, pose) pairs resolve to loaded sprites');
}

section('story beats use the right art');
{
  const { SCENES, CHAR_POSES } = boot().game;
  const sprite = (c) => CHAR_POSES[c.who][c.pose || 'idle'];
  const castOf = (id, i) => SCENES[id].pages[i].cast || SCENES[id].cast;
  const find = (id, i, who) => castOf(id, i).find(c => c.who === who);
  check(sprite(find('interlude', 0, 'gudetama')) === 'gudetama_bacon', 'interlude: envelope under Gudetama\'s bacon blanket');
  check(sprite(find('w2_end', 0, 'gudetama')) === 'gudetama_bacon', 'w2_end note: Gudetama under the bacon blanket');
  check(sprite(find('w3_end', 1, 'retsuko')) === 'retsuko_roar', 'w3_end: Retsuko\'s thunder roar');
  check(sprite(find('w3_end', 3, 'retsuko')) === 'retsuko_sing', 'w3_end: Retsuko sings at the concert');
  check(sprite(find('w4_end', 3, 'kiki')) === 'kiki_star', 'w4_end: Kiki holds a star');
  check(sprite(find('w4_end', 3, 'lala')) === 'lala_wand', 'w4_end: Lala with her wand');
  check(sprite(find('w5_end', 1, 'kuromi')) === 'kuromi_angry', 'w5_end: Kuromi angry');
  check(sprite(find('finale', 2, 'kuromi')) === 'kuromi_happy', 'finale: Kuromi happy once invited');
  check(sprite(find('w5_intro', 0, 'badtzmaru')) === 'badtzmaru_arms', 'w5_intro: Badtz-Maru arms crossed');
}

section('scene layouts: cast fits and does not overlap');
{
  const t = boot();
  const { SCENES, STAGE_Y, charWidth, VIEW_W } = t.game;
  let pages = 0;
  for (const [id, sc] of Object.entries(SCENES)) {
    sc.pages.forEach((p, i) => {
      pages++;
      const cast = (p.cast || sc.cast || []).map(c => {
        const h = c.h || (p.kind === 'book' ? 110 : 96);
        const w = charWidth(c.who, c.pose || 'idle', h);
        return { who: c.who, l: c.x - w / 2, r: c.x + w / 2, y: c.y !== undefined ? c.y : STAGE_Y[p.kind] };
      }).sort((a, b) => a.l - b.l);
      cast.forEach(c => check(c.l >= 0 && c.r <= VIEW_W, `${id}[${i}]: ${c.who} off screen (${c.l.toFixed(0)}..${c.r.toFixed(0)})`));
      for (let k = 1; k < cast.length; k++) {
        const a = cast[k - 1], b = cast[k];
        if (Math.abs(a.y - b.y) > 60) continue;   // different heights (e.g. on a rainbow) don't collide
        const overlap = a.r - b.l;
        check(overlap <= 10, `${id}[${i}]: ${a.who} and ${b.who} overlap by ${overlap.toFixed(0)}px`);
      }
    });
  }
  console.log('  ' + pages + ' scene pages laid out');
}

section('player art + hitbox');
{
  const t = boot();
  t.frame(); t.key('Enter'); t.key('Escape'); t.frame(5);
  const p = t.game.player;
  check(p.w === 24 && p.h === 32, `player hitbox is 24x32 (got ${p.w}x${p.h})`);
  const widths = [];
  for (const pose of ['idle', 'side', 'jump', 'float']) {
    const f = t.game.charArtFrame('marmar', pose);
    check(!!f && f.img.src.endsWith('marmar_' + pose + '.png'), `player ${pose} uses marmar_${pose}`);
    const h = t.game.PLAYER_ART_H['marmar_' + pose];
    check(h >= 38 && h <= 52, `player ${pose} drawn 38-52px tall (got ${h})`);
    if (f) widths.push(h * f.sw / f.sh);
  }
  const wmin = Math.min(...widths), wmax = Math.max(...widths);
  check(wmax <= 92 && wmax / wmin <= 2.2, `player width stays in a sane range across poses (${wmin.toFixed(0)}..${wmax.toFixed(0)}px)`);
  // pose follows onGround / vx / vy
  const pp = t.game.playerPose;
  check(pp({ onGround: true, vx: 0, vy: 0 }) === 'idle', 'standing → idle');
  check(pp({ onGround: true, vx: 4.5, vy: 0 }) === 'side' && pp({ onGround: true, vx: -4.5, vy: 0 }) === 'side', 'walking → side');
  check(pp({ onGround: false, vx: 0, vy: -5 }) === 'jump' && pp({ onGround: false, vx: 4.5, vy: -1 }) === 'jump', 'rising → jump');
  check(pp({ onGround: false, vx: 0, vy: 3 }) === 'float' && pp({ onGround: false, vx: 0, vy: 0 }) === 'float', 'falling → float');
  // real frames: walk left (side sprite mirrored), then jump (front sprite, never mirrored)
  t.frame(130);
  t.calls.length = 0;
  t.win.dispatch('keydown', { code: 'ArrowRight', repeat: false, preventDefault() {} });
  t.frame(3);
  const drawn = () => t.calls.filter(c => c[0] === 'drawImage').map(c => c[1]);
  check(drawn().some(src => /marmar_side/.test(src)), 'walking draws marmar_side');
  t.win.dispatch('keyup', { code: 'ArrowRight', preventDefault() {} });
  t.calls.length = 0;
  t.win.dispatch('keydown', { code: 'Space', repeat: false, preventDefault() {} });
  t.frame(2);
  t.win.dispatch('keyup', { code: 'Space', preventDefault() {} });
  check(drawn().some(src => /marmar_jump/.test(src)), 'jumping draws marmar_jump (got ' + drawn().join(',') + ')');
  check(p.w === 24 && p.h === 32, 'hitbox unchanged after moving');
}

section('front-facing art is never mirrored');
{
  const t = boot();
  t.frame(); t.key('Enter'); t.key('Escape'); t.frame();
  t.teleportToGoal(); t.frame();          // world 1 end: My Melody stands flipped (flip:true)
  check(t.label() === 'scene:w1_end', 'in w1_end');
  t.calls.length = 0; t.frame();
  const flips = t.calls.filter(c => c[0] === 'scale' && c[1] < 0).length;
  const melody = t.calls.filter(c => c[0] === 'drawImage' && /mymelody/.test(c[1])).length;
  check(melody > 0 && flips === 0, `flip:true on a front-facing sprite draws it unmirrored (${flips} mirrors)`);
}

section('loading screen');
{
  const t = boot({ art: 'pending' });
  t.frame(3);
  t.key('Enter'); t.frame();
  check(t.game.state === 'start', 'Enter while sprites are loading stays on the start screen');
  t.frame(Math.ceil(4000 / FPS_MS) + 2);
  t.key('Enter'); t.frame();
  check(t.game.state === 'scene', 'after the 4s loading timeout the game starts anyway (got ' + t.label() + ')');
}

section('art fails to load: fallbacks, still playable to the end');
{
  const t = boot({ art: 'error' });
  check(t.game.artLoad.failed === t.images.length && t.game.artLoad.loaded === 0, 'every image failed');
  check(Object.keys(t.game.CHAR_ART).length === 0, 'CHAR_ART stays empty → pixel-grid/blob fallbacks');
  check(t.game.charArtFrame('marmar', 'idle') === null, 'no art frame for Marmar');
  const seen = playToWin(t);
  check(JSON.stringify(seen) === JSON.stringify(EXPECTED_STORY), 'story plays to the win screen without art (got ' + seen.join(' → ') + ')');
}

section('some art fails: missing poses use the default sprite');
{
  const t = boot({ art: 'pending' });
  // only the default sprites load
  const defaults = new Set(Object.values(t.game.CHAR_POSES).map(p => p.default));
  t.images.forEach(img => {
    const name = img.src.replace(/^.*\/|\.png$/g, '');
    img.complete = true;
    if (defaults.has(name)) { img.naturalWidth = 96; img.naturalHeight = 96; img.onload(); } else img.onerror();
  });
  t.frame();
  const f = t.game.charArtFrame('kuromi', 'angry');
  check(!!f && f.img.src.endsWith('kuromi_idle.png'), 'kuromi angry falls back to kuromi_idle when kuromi_angry fails');
  t.key('Enter'); t.frame();
  check(t.game.state === 'scene', 'game starts once all images settled');
}

section('default sprite fails: another sprite of the same character is used');
{
  const t = boot({ art: 'pending' });
  const keep = new Set(['kuromi_happy', 'gudetama_bacon']);
  t.images.forEach(img => {
    const name = img.src.replace(/^.*\/|\.png$/g, '');
    img.complete = true;
    if (keep.has(name)) { img.naturalWidth = 154; img.naturalHeight = 192; img.onload(); } else img.onerror();
  });
  t.frame();
  const f = t.game.charArtFrame('kuromi', 'angry');
  check(!!f && f.img.src.endsWith('kuromi_happy.png'), 'kuromi angry (and idle failed) → kuromi_happy, not the grid');
  const g = t.game.charArtFrame('gudetama', 'idle');
  check(!!g && g.img.src.endsWith('gudetama_bacon.png'), 'gudetama idle → gudetama_bacon');
  check(t.game.charArtFrame('marmar', 'idle') === null, 'marmar with nothing loaded → grid fallback');
}

section('late art never pops in mid-scene');
{
  const t = boot({ art: 'pending' });
  t.frame(Math.ceil(4000 / FPS_MS) + 2);   // loading times out with nothing loaded
  t.key('Enter'); t.frame();
  check(t.label() === 'scene:opening', 'opening starts without art');
  // all images arrive while the opening is on screen
  settleImages(t.images, 'load');
  t.frame(3);
  check(t.game.charArtFrame('marmar', 'happy') === null, 'art that arrives mid-scene is held back');
  t.key('Escape'); t.frame();
  check(t.label() === 'playing:0', 'into world 1');
  const f = t.game.charArtFrame('marmar', 'side');
  check(!!f && /marmar_side/.test(f.img.src), 'held-back art appears at the next world/scene');
}

section('Tap during Loading… is remembered');
{
  const t = boot({ art: 'pending' });
  t.frame(2);
  t.pressJumpButton(); t.frame();
  check(t.game.state === 'start', 'still on the start screen while loading');
  settleImages(t.images, 'load');
  t.frame(2);
  check(t.label() === 'scene:opening', 'starts by itself once the art is ready (got ' + t.label() + ')');
}

section('high-DPI backing store');
{
  // a phone: canvas 472 CSS px wide at devicePixelRatio 3 → 1416 device px
  const t = boot({ cssW: 472, dpr: 3 });
  t.frame(2);
  check(t.canvas.width === 1600 && t.canvas.height === 960, `backing store is 2x (got ${t.canvas.width}x${t.canvas.height})`);
  check(t.game.renderScale === 2, 'renderScale 2');
  const st = t.calls.filter(c => c[0] === 'setTransform').pop();
  check(!!st && st[1] === 2 && st[4] === 2 && st[5] === 0 && st[6] === 0, 'drawn through setTransform(2,0,0,2,0,0)');
  check(t.canvas.style.imageRendering === 'auto', 'uneven 1416/1600 scale → image-rendering auto');
  t.key('Enter'); t.frame();
  const sb = t.game.SKIP_BOX;
  t.tapCanvas(sb.x + sb.w / 2, sb.y + sb.h / 2); t.frame();
  check(t.label() === 'playing:0', 'Skip box tap still maps correctly (got ' + t.label() + ')');
  // desktop at 1x, exactly 800 px: stays 1x and pixelated
  const d = boot({ cssW: 800, dpr: 1 });
  d.frame(2);
  check(d.canvas.width === 800 && d.game.renderScale === 1, 'desktop 800px @1x → 1x backing');
  check(d.canvas.style.imageRendering === '' || d.canvas.style.imageRendering === undefined, 'exact 1:1 keeps the stylesheet\'s pixelated');
  // retina laptop 880px @2x → 2x
  const r = boot({ cssW: 880, dpr: 2 });
  r.frame(2);
  check(r.canvas.width === 1600, 'retina 880px @2x → 2x backing');
}

section('script stays ES2018 (old iPads)');
{
  // strip comments and string/template text, then look for newer syntax
  const stripCode = (src) => {
    let code = '', i = 0;
    while (i < src.length) {
      const c = src[i], d = src[i + 1];
      if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (c === '/' && d === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
      if (c === '"' || c === "'" || c === '`') {
        i++;
        while (i < src.length && src[i] !== c) { if (src[i] === '\\') i++; i++; }
        i++; code += c + c; continue;
      }
      code += c; i++;
    }
    return code;
  };
  const BANNED = [
    [/\?\?/, '?? / ??= (nullish)'], [/\?\.(?!\d)/, '?. (optional chaining)'],
    [/\|\|=/, '||='], [/&&=/, '&&='], [/\b\d+_\d/, 'numeric separator'],
    [/\.replaceAll\(/, 'replaceAll'], [/\.at\(/, '.at()'],
    [/class\s+\w+[^{]*\{[^}]*\b\w+\s*=\s*[^=]/, 'class fields'],
    [/(^|[^.\w])await\b/, 'await'], [/\bcatch\s*\{/, 'optional catch binding'],
    [/\.(flat|flatMap|matchAll)\(/, 'ES2019+ array/string method'],
    [/\bObject\.fromEntries\b|\bglobalThis\b|\bBigInt\b/, 'ES2019+ global'],
  ];
  const offenders = (src) => { const code = stripCode(src); return BANNED.filter(([re]) => re.test(code)).map(([, w]) => w); };
  // the scanner itself works (and ignores strings/comments)
  check(offenders("a = b ?? c; d = e?.f; g ||= 1; h.at(-1);").length === 4, 'scanner flags ??, ?., ||=, .at()');
  check(offenders("s = 'why?.'; t = \"a ?? b\"; // x ||= y").length === 0, 'scanner ignores strings and comments');
  for (const w of offenders(SOURCE)) check(false, 'index.html script uses ' + w);
  console.log('  no ES2019+ syntax in ' + stripCode(SOURCE).length + ' chars of code');
}
console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
