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

function makeCtx(calls, opts = {}) {
  const props = { font: '10px sans-serif', globalAlpha: 1 };
  const special = {
    setTransform: (...a) => calls.push(['setTransform', ...a]),
    scale: (...a) => calls.push(['scale', ...a]),
    drawImage: (img, ...a) => calls.push(['drawImage', img && img.src, ...a]),
    setLineDash: (a) => calls.push(['setLineDash', a]),
    fillText: (t, ...a) => calls.push(['fillText', String(t), ...a]),
    fillRect: (...a) => calls.push(['fillRect', props.globalCompositeOperation || 'source-over', String(props.fillStyle), ...a]),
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
    set(_, k, v) {
      if (k === 'globalCompositeOperation' && opts.noSaturation && v === 'saturation') return true;   // like a browser without it
      props[k] = v; return true;
    },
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
function boot({ art = 'load', cssW = 400, dpr, noSaturation = false } = {}) {
  let now = 0;
  const images = [];
  const calls = [];
  let rafQueue = [];
  const ctx = makeCtx(calls, { noSaturation });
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
    holdJumpButton(down) {
      const b = buttons.find(b => b.dataset.control === 'jump');
      b.dispatch(down ? 'pointerdown' : 'pointerup', { pointerId: 3, preventDefault() {} });
    },
    hold(code, down) { win.dispatch(down ? 'keydown' : 'keyup', { code, repeat: false, preventDefault() {} }); },
    texts() { return calls.filter(c => c[0] === 'fillText').map(c => c[1]); },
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
  // last heart lost: a nap with Gudetama, then hearts refill to 3, no game over
  p.hearts = 1; p.invuln = 0; p.y = 480 + 200; p.vy = 0;
  t.frame();
  check(t.game.state === 'nap', 'out of hearts → nap (got ' + t.game.state + ')');
  t.frame(t.game.NAP_FRAMES + 1);
  check(p.hearts === 3 && t.game.state === 'playing', 'after the nap: 3 hearts, still playing (hearts ' + p.hearts + ', ' + t.game.state + ')');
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
    // LEVELS: every original field of every level is unchanged; only the new
    // story fields (ribbon, diary, pans) may be added
    const evalLevels = (src) => {
      const b = block(src, 'const LEVELS = [', '\n];');
      return b && vm.runInNewContext('(' + b.slice('const LEVELS = '.length, -1) + ')');
    };
    const mainLv = evalLevels(orig), curLv = evalLevels(html);
    check(!!mainLv && !!curLv && mainLv.length === curLv.length, 'LEVELS: same number of levels as main');
    const NEW_FIELDS = ['ribbon', 'diary', 'pans'];
    (mainLv || []).forEach((m, i) => {
      const c = curLv[i] || {};
      for (const k of Object.keys(m)) check(JSON.stringify(m[k]) === JSON.stringify(c[k]), `LEVELS[${i}].${k} differs from main`);
      for (const k of Object.keys(c)) check(k in m || NEW_FIELDS.includes(k), `LEVELS[${i}].${k}: unexpected new field`);
    });
    same('physics constants', block(orig, 'const GRAVITY', 'const STOMP_BOUNCE = -11;'), block(html, 'const GRAVITY', 'const STOMP_BOUNCE = -11;'));
    same('tile constants', block(orig, 'const VIEW_W', 'const GROUND_TOP = 10;'), block(html, 'const VIEW_W', 'const GROUND_TOP = 10;'));
    // hurt() changed on purpose (out of hearts → nap); its other behaviour is
    // checked in 'hurt + nap + Gudetama pans'. update() gained Ear Flutter, which is
    // checked to be off (identical physics) before world 4 in 'ear flutter'.
    for (const fn of ['buildLevel', 'solidAt', 'resolveAxis', 'updateMovers', 'collideMovers', 'cameraX']) {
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
  for (const [id, sc] of Object.entries(SCENES)) sc.pages.forEach((p, i) => { if (p.name) checkLine(`${id}[${i}].name`, p.name, 30, 560); });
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
   ['gudetama','sleep'], ['marmar','idle'], ['marmar','side'], ['marmar','jump'], ['marmar','float'],
   ['gudetama','idle'], ['marmar','sleep'], ['kuromi','side']]      // pans, nap, diary pages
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

// ---------- story gameplay (ribbons, grey to colour, diary, Gudetama, flutter) ----------
// Boot and play into world i (index), skipping scenes; returns the harness.
function gotoWorld(i, opts) {
  const t = boot(opts);
  t.frame(); t.key('Enter'); t.frame();
  for (let w = 0; ; w++) {
    let guard = 0;
    while (t.game.state === 'scene' && guard++ < 20) { t.key('Escape'); t.frame(); }
    if (w === i) break;
    t.teleportToGoal(); t.frame();
    while (t.game.state === 'scene') { t.key('Escape'); t.frame(); }
    t.frame(framesFor(t.game.LOCK_SCREEN_MS));
    t.key('Enter'); t.frame();
  }
  if (t.label() !== 'playing:' + i) throw new Error('gotoWorld(' + i + ') ended in ' + t.label());
  t.frame(2);
  return t;
}
const TILE_PX = 40;
const centreOn = (p, x, y) => { p.x = x - p.w / 2; p.y = y - p.h / 2; };

section('story pickups: placement + reachability');
{
  const { LEVELS, WORLDS } = boot().game;
  LEVELS.forEach((L, li) => {
    const where = `LEVELS[${li}] (${L.name})`;
    const gap = (c) => L.gaps.some(([s, n]) => c >= s && c < s + n);
    // standable segments: ground runs, platforms, movers (x-movers over their whole
    // travel; y-movers as a lift: one segment per row it passes, linked together)
    const segs = [];
    for (let c = 0; c < L.width; c++) {
      if (gap(c)) continue;
      const last = segs[segs.length - 1];
      if (last && last.row === 10 && last.c1 === c - 1) last.c1 = c; else segs.push({ row: 10, c0: c, c1: c });
    }
    L.platforms.forEach(([c, r, n]) => segs.push({ row: r, c0: c, c1: c + n - 1 }));
    L.movers.forEach(([c, r, n, axis, range]) => {
      if (axis === 'x') segs.push({ row: r, c0: c - range, c1: c + n - 1 + range });
      else { const lift = []; for (let k = r - range; k <= r + range; k++) { const sg = { row: k, c0: c, c1: c + n - 1 }; segs.push(sg); lift.push(sg); }
             lift.forEach(a => { a.lift = lift; }); }
    });
    const hgap = (a, b) => Math.max(0, b.c0 - a.c1 - 1, a.c0 - b.c1 - 1);
    // a jump rises ≤ 3 tiles (~123px) and carries ~4 tiles; a full 3-tile rise only over a short gap
    const canJump = (a, b) => { const rise = a.row - b.row, g = hgap(a, b); return rise <= 3 && g <= (rise >= 3 ? 2 : 4); };
    const start = segs.find(sg => sg.row === 10 && L.start[0] >= sg.c0 && L.start[0] <= sg.c1);
    const seen = new Set([start]), todo = [start];
    while (todo.length) {
      const a = todo.pop();
      for (const b of segs.concat(a.lift || [])) if (!seen.has(b) && (canJump(a, b) || (a.lift && a.lift.includes(b)))) { seen.add(b); todo.push(b); }
    }
    const reachable = [...seen];
    const solid = (c, r) => (r >= 10 && r <= 11 && !gap(c)) || L.platforms.some(([pc, pr, n]) => pr === r && c >= pc && c < pc + n);
    const inPatrol = (c, margin) => L.enemies.some(([ec, , range]) => c >= ec - range - margin && c <= ec + range + 1 + margin);
    // an item at (c, r) floating 1..3 tiles above a reachable surface
    const reachItem = (c, r) => reachable.some(sg => c >= sg.c0 - 1 && c <= sg.c1 + 1 && sg.row - r >= 1 && sg.row - r <= 3);

    const ribbon = WORLDS[li].ribbon;
    if (ribbon) {
      check(Array.isArray(L.ribbon), `${where}: has a ribbon pickup`);
      if (L.ribbon) {
        const [c, r] = L.ribbon;
        check(r === 9 && !gap(c) && solid(c, 10), `${where}: ribbon sits on the ground path, not over a gap (${c},${r})`);
        check(c < L.goal[0] && L.goal[0] - c <= 10, `${where}: ribbon within the last 10 tiles before the goal (col ${c}, goal ${L.goal[0]})`);
        check(!inPatrol(c, 0), `${where}: ribbon not inside a Gloomie's patrol`);
        check(reachable.some(sg => sg.row === 10 && c >= sg.c0 && c <= sg.c1), `${where}: ribbon on reachable ground`);
      }
    } else {
      check(!L.ribbon, `${where}: no ribbon pickup in the castle (Kuromi gives violet)`);
    }
    check(Array.isArray(L.diary), `${where}: has a diary page`);
    if (L.diary) {
      const [c, r] = L.diary;
      check(!solid(c, r), `${where}: diary page not inside a block`);
      check(reachItem(c, r), `${where}: diary page (${c},${r}) is ≤3 tiles above a reachable surface`);
      check(r <= 5, `${where}: diary page is somewhere high (row ${r})`);
    }
    check(Array.isArray(L.pans) && L.pans.length === 2, `${where}: two Gudetama pans`);
    (L.pans || []).forEach(([c, r], k) => {
      check(r === 10 && solid(c, 10) && solid(c - 1, 10) && solid(c + 1, 10), `${where}: pan ${k} on solid ground away from gap edges (col ${c})`);
      check(!inPatrol(c, 1), `${where}: pan ${k} clear of Gloomie patrols (col ${c})`);
      check(reachable.some(sg => sg.row === 10 && c >= sg.c0 && c <= sg.c1), `${where}: pan ${k} on reachable ground`);
      check(c > L.start[0] + 3 && c < L.goal[0] - 3, `${where}: pan ${k} mid-level`);
    });
  });
  console.log('  ribbons on the ground path, diary pages reachable, pans on safe ground');
}

section('ribbon pickup → bloom → results say "found"');
{
  const t = gotoWorld(0);
  const g = t.game, p = g.player, r = g.level.ribbon;
  check(!!r && !r.got, 'world 1 has an uncollected ribbon');
  // backstop: reaching the goal without it (only possible by teleport) collects it there
  const t0 = gotoWorld(0);
  t0.teleportToGoal(); t0.frame();
  check(t0.game.level.ribbon.got && t0.game.level.ribbon.viaGoal && t0.game.worldColour === 1, 'goal backstop collects a missed ribbon (full colour)');
  t0.key('Escape'); t0.frame(3);
  check(t0.label() === 'levelcomplete:0' && t0.texts().includes('Red Ribbon found!'), 'results then say it was found');
  // any height in its column catches it (even far above the screen top)
  centreOn(p, r.x, -60); p.vy = 0; p.invuln = 60;
  t.frame();
  check(r.got && !r.viaGoal && g.progress.ribbons[0] === true, 'ribbon collected (even high above it)');
  check(g.level.fx.some(f => f.kind === 'bloom') && g.level.fx.some(f => f.kind === 'text' && f.text === 'Red Ribbon!'), 'bloom ring + "Red Ribbon!" popup');
  t.frame(g.BLOOM_FRAMES + 5);
  check(g.worldColour === 1, 'world blooms to full colour (got ' + g.worldColour + ')');
  t.teleportToGoal(); t.frame(); t.key('Escape'); t.frame(3);
  check(t.label() === 'levelcomplete:0', 'results');
  check(t.texts().includes('Red Ribbon found!'), 'results screen says "Red Ribbon found!"');
}

section('grey to colour');
{
  const t = gotoWorld(0);
  const g = t.game, hearts = g.level.hearts;
  check(Math.abs(g.worldColour - g.GLOOM_START) < 1e-9 && g.GLOOM_START <= 0.2, 'world starts ~85% grey (colour ' + g.worldColour + ')');
  const satFill = () => t.calls.filter(c => c[0] === 'fillRect' && c[1] === 'saturation');
  g.player.invuln = 0;                     // not blinking, so Marmar is drawn this frame
  t.calls.length = 0; t.frame();
  const sat = satFill();
  check(sat.length === 1 && /rgba\(128,128,128,0\.850\)/.test(sat[0][2]), 'one saturation overlay at alpha 0.85 (got ' + (sat[0] && sat[0][2]) + ')');
  // order: world + Gloomies under the overlay, Marmar/friend/HUD over it
  const idx = (pred) => t.calls.findIndex(pred);
  const iSat = idx(c => c[0] === 'fillRect' && c[1] === 'saturation');
  const iMarmar = idx(c => c[0] === 'drawImage' && /marmar_/.test(c[1]));
  const iFriend = idx(c => c[0] === 'drawImage' && /mymelody_/.test(c[1]));
  const iGloomie = t.calls.findIndex(c => c[0] === 'fillRect' && c[2] === '#bdb7c9');   // Gloomie cloud grey
  const iHud = idx(c => c[0] === 'fillText' && /^Score /.test(c[1]));
  check(iSat > 0 && iMarmar > iSat && iHud > iSat, 'Marmar and the HUD are drawn after (over) the Gloom');
  check(iFriend === -1 || iFriend > iSat, 'the goal friend is drawn in full colour');
  check(iGloomie === -1 || iGloomie < iSat, 'Gloomies are under the Gloom');
  // half the hearts → halfway to 70%
  const half = Math.floor(hearts.length / 2);
  for (let k = 0; k < half; k++) hearts[k].got = true;
  const want = g.GLOOM_START + (g.GLOOM_HEARTS - g.GLOOM_START) * half / hearts.length;
  check(Math.abs(g.colourTarget() - want) < 1e-9, `target with ${half}/${hearts.length} hearts = ${want.toFixed(3)}`);
  t.frame(60);
  check(Math.abs(g.worldColour - want) < 1e-9, 'displayed colour eases to it (' + g.worldColour.toFixed(3) + ')');
  hearts.forEach(h => { h.got = true; });
  t.frame(60);
  check(Math.abs(g.worldColour - g.GLOOM_HEARTS) < 1e-9 && g.GLOOM_HEARTS >= 0.55 && g.GLOOM_HEARTS <= 0.65, 'every heart → ~60% colour, no more');
  // ribbon → full colour, no overlay at all
  const r = g.level.ribbon, p = g.player;
  centreOn(p, r.x, r.y); p.invuln = 60; t.frame(g.BLOOM_FRAMES + 2);
  check(g.worldColour === 1, 'ribbon → 100% colour');
  t.calls.length = 0; t.frame();
  check(satFill().length === 0, 'full colour: no saturation overlay drawn');
  // castle: hearts restore up to 70%, no ribbon
  const c = gotoWorld(4);
  c.game.level.hearts.forEach(h => { h.got = true; });
  c.frame(80);
  check(c.game.level.ribbon === null && Math.abs(c.game.worldColour - c.game.GLOOM_HEARTS) < 1e-9, 'castle: no ribbon, hearts restore up to 60%');
  // a browser without the 'saturation' blend: no overlay at all (the world just stays in colour)
  const ns = gotoWorld(0, { noSaturation: true });
  ns.calls.length = 0; ns.frame();
  check(!ns.calls.some(c => c[0] === 'fillRect' && /^rgba\((128,128,128|214,210,224),/.test(c[2])), 'saturation unsupported → overlay skipped (no grey fill over the world)');
  // drawn through the 2x high-DPI transform too
  const hd = gotoWorld(0, { cssW: 472, dpr: 3 });
  hd.calls.length = 0; hd.frame();
  check(hd.game.renderScale === 2 && hd.calls.some(c => c[0] === 'fillRect' && c[1] === 'saturation' && c[3] === 0 && c[4] === 0 && c[5] === 800 && c[6] === 480),
    'overlay covers the 800x480 game area under the 2x transform');
}

section('diary page: popup pauses the level, resumes exactly');
{
  const t = gotoWorld(1);
  const g = t.game, p = g.player, d = g.level.diary;
  check(!!d && !d.got && g.diaryCount() === 0, 'world 2 diary page waiting');
  t.calls.length = 0; t.frame();
  check(t.texts().includes('x0'), 'HUD shows x0 diary pages');
  centreOn(p, d.x, d.y + 6); p.vy = -3; p.vx = 0; p.invuln = 0;
  t.frame();
  check(t.label() === 'scene:diary_2', 'picking it up opens Kuromi\'s page (got ' + t.label() + ')');
  check(g.diaryCount() === 1 && g.progress.diary[1] === true, 'diary count 1');
  const snap = () => JSON.stringify({ x: p.x, y: p.y, vx: p.vx, vy: p.vy, h: p.hearts, inv: p.invuln, cp: p.checkpoint,
    en: g.level.enemies.map(e => [e.x, e.vx, e.alive]), mv: g.level.movers.map(m => [m.x, m.y, m.t]),
    hearts: g.level.hearts.map(h => h.got), banner: 0 });
  const before = snap();
  // mashing during the scene lock does nothing; later presses finish + close the page
  for (let i = 0; i < 5; i++) { t.key('Space'); t.frame(); }
  check(t.label() === 'scene:diary_2', 'mashing Jump does not skip the page');
  t.frame(framesFor(g.LOCK_SCENE_MS) + 60);
  t.calls.length = 0; t.frame();
  check(t.texts().includes('Grievance No. 2') && t.texts().includes("Kuromi's secret diary"), 'page shows "Grievance No. 2" in the diary style');
  check(snap() === before, 'nothing moved while the page was open');
  t.key('Space'); t.key('Space');
  check(t.label() === 'playing:1', 'two presses: finish typing, close → playing (got ' + t.label() + ')');
  check(snap() === before, 'resumes exactly where it was (player, Gloomies, movers, hearts)');
  const y0 = p.y; t.frame();
  check(p.y < y0 && p.vy > -3, 'the jump carries on from the same velocity');
  t.calls.length = 0; t.frame();
  check(t.texts().includes('x1'), 'HUD shows x1');
  // Skip/Esc also resumes
  const t2 = gotoWorld(0);
  const d2 = t2.game.level.diary; centreOn(t2.game.player, d2.x, d2.y); t2.game.player.vy = 0; t2.frame();
  check(t2.label() === 'scene:diary_1', 'world 1 page');
  t2.key('Escape'); t2.frame();
  check(t2.label() === 'playing:0', 'Esc closes the page back into the level');
}

section('HUD: diary count + ribbon slot, clear of the level name');
{
  const t = gotoWorld(2);
  const g = t.game;
  const hud = g.hudLayout();
  check(hud.ribbonX !== null, 'ribbon slot shown in a ribbon world');
  const dashed = () => t.calls.some(c => c[0] === 'setLineDash' && c[1].length > 0);
  t.calls.length = 0; t.frame();
  check(dashed(), 'ribbon slot is an empty dashed outline before the ribbon');
  const r = g.level.ribbon; centreOn(g.player, r.x, r.y); g.player.invuln = 60; t.frame(3);
  t.calls.length = 0; t.frame();
  check(r.got && !dashed(), 'ribbon slot filled once found');
  // worst case: huge score and 5 pages, every world
  const g4 = gotoWorld(4).game;
  check(g4.hudLayout().ribbonX === null, 'castle: no ribbon slot');
  const lv = g.LEVELS;
  lv.forEach((L, i) => {
    const nameW = approxWidth(L.name, 16) + 24, pillLeft = 800 - nameW - 10;
    // hudLayout with score 99999 and 5 pages: 168 + w('Score 99999') + 22 + 14 + w('x5') + 10 (+52)
    const right = 168 + approxWidth('Score 99999', 18) + 22 + 14 + approxWidth('x5', 18) + 10 + (g.WORLDS[i].ribbon ? 52 : 0);
    check(right + 8 <= pillLeft, `HUD (right ${right.toFixed(0)}) clear of "${L.name}" pill (${pillLeft.toFixed(0)})`);
  });
}

section('win screen: diary totals + bonus page at 5/5');
{
  const t = boot();
  t.frame(); t.key('Enter'); t.frame();
  // find two pages along the way, then teleport through
  let guard = 0;
  while (t.game.state !== 'win' && guard++ < 20000) {
    const s = t.game.state;
    if (s === 'scene') { t.key('Escape'); t.frame(); }
    else if (s === 'playing') {
      const i = t.game.levelIndex, d = t.game.level.diary;
      if ((i === 0 || i === 3) && d && !d.got) { centreOn(t.game.player, d.x, d.y); t.game.player.vy = 0; t.frame(); continue; }
      t.teleportToGoal(); t.frame();
    } else if (s === 'levelcomplete') { t.frame(framesFor(t.game.LOCK_SCREEN_MS)); t.key('Enter'); t.frame(); }
  }
  t.calls.length = 0; t.frame();
  check(t.game.state === 'win' && t.texts().includes('Diary pages: 2/5'), 'win screen: "Diary pages: 2/5" (got ' + t.texts().filter(s => /Diary/.test(s)).join(',') + ')');
  // all five → the "NOT a grievance" bonus page after the finale, then the win screen
  const b = boot();
  b.frame(); b.key('Enter'); b.frame();
  const seen = [];
  guard = 0;
  while (b.game.state !== 'win' && guard++ < 20000) {
    const l = b.label(); if (seen[seen.length - 1] !== l) seen.push(l);
    const s = b.game.state;
    if (s === 'scene') { b.key('Escape'); b.frame(); }
    else if (s === 'playing') {
      const d = b.game.level.diary;
      if (d && !d.got) { centreOn(b.game.player, d.x, d.y); b.game.player.vy = 0; b.frame(); continue; }
      b.teleportToGoal(); b.frame();
    } else if (s === 'levelcomplete') { b.frame(framesFor(b.game.LOCK_SCREEN_MS)); b.key('Enter'); b.frame(); }
  }
  check(seen.slice(-2).join() === 'scene:finale,scene:diary_bonus', 'finale → bonus diary page (got ' + seen.slice(-3).join(' → ') + ')');
  check(b.game.SCENES.diary_bonus.pages[0].name === 'NOT a grievance', 'bonus page is the "NOT a grievance" page');
  b.calls.length = 0; b.frame();
  check(b.texts().some(s => s.startsWith('Diary pages: 5/5')), 'win screen: "Diary pages: 5/5"');
  // playing again resets the count
  b.frame(framesFor(b.game.LOCK_SCREEN_MS)); b.key('Enter'); b.frame();
  check(b.label() === 'playing:0' && b.game.diaryCount() === 0, 'play again: diary pages reset');
}

section('ribbon: jumping off the last raised platform still collects it');
{
  // the reviewer's scenario: hold Right, jump off the last raised platform before the ribbon
  // (with and without holding Jump to flutter), at several take-off moments
  const PLATS = [[0, 56], [1, 77], [2, 86], [3, 86]];   // [world, platform col] (row 5 in each)
  for (const [w, col] of PLATS) {
    for (const jumpAt of [0, 5, 10, 15]) for (const holdJump of [false, true]) {
      const t = gotoWorld(w);
      const g = t.game, p = g.player;
      g.level.enemies.forEach(e => { e.alive = false; });            // keep the run deterministic
      p.x = col * TILE_PX + 8; p.y = 5 * TILE_PX - p.h; p.vy = 0; p.onGround = true; p.invuln = 9999;
      t.hold('ArrowRight', true);
      let f = 0;
      while (f < 400) {
        if (t.game.state === 'scene' && /^diary_/.test(t.game.scene.id)) { t.key('Escape'); t.hold('ArrowRight', true); if (holdJump && f > jumpAt) t.hold('Space', true); }
        else if (t.game.state !== 'playing') break;                 // reached the goal
        if (f === jumpAt) t.hold('Space', true);
        if (f === jumpAt + 2 && !holdJump) t.hold('Space', false);
        t.frame(); f++;
        if (p.y > 600) break;
      }
      // hopped right over the goal to the level's end wall? walk back to the friend
      t.hold('ArrowRight', false); t.hold('Space', false);
      if (t.game.state === 'playing') { let k = 0; while (!p.onGround && k++ < 120) t.frame(); t.hold('ArrowLeft', true); k = 0; while (t.game.state === 'playing' && k++ < 200) t.frame(); t.hold('ArrowLeft', false); }
      check(t.game.state === 'scene' && /_end$/.test(t.game.scene.id), `world ${w + 1}: run from col ${col} (jump at ${jumpAt}${holdJump ? ", held" : ""}) reaches the goal (${t.label()}, x ${(p.x / TILE_PX).toFixed(1)}, y ${p.y.toFixed(0)}, f ${f})`);
      t.hold('ArrowRight', false); t.hold('Space', false);
      const r = g.level.ribbon;
      check(r.got && !r.viaGoal, `world ${w + 1}: jump off col ${col} at frame ${jumpAt}${holdJump ? ' (holding Jump)' : ''} → ribbon collected on the way (state ${t.label()})`);
    }
  }
}

section('checkpoints only on solid ground (never on a moving platform)');
{
  const t = gotoWorld(3);                 // Starry Night: a mover crosses the gap at cols 13-16
  const g = t.game, p = g.player, m = g.level.movers[0];
  const isSolidSpot = (c) => {
    const row = Math.round((c.y + 4 + p.h) / TILE_PX);
    const solid = (col) => row === 10 ? !g.LEVELS[3].gaps.some(([s0, n]) => col >= s0 && col < s0 + n)
      : g.LEVELS[3].platforms.some(([pc, pr, n]) => pr === row && col >= pc && col < pc + n);
    return solid(Math.floor(c.x / TILE_PX)) && solid(Math.floor((c.x + p.w - 1) / TILE_PX));
  };
  let bad = 0, rode = 0, last = p.checkpoint;
  p.x = m.x + m.w / 2 - p.w / 2; p.y = m.y - p.h; p.vy = 0; p.invuln = 0;
  for (let i = 0; i < 300; i++) {
    t.frame(); p.invuln = 0;
    if (p.onGround && Math.abs(p.y + p.h - m.y) < 1) rode++;
    if (p.checkpoint !== last) { last = p.checkpoint; if (!isSolidSpot(last)) bad++; }
  }
  check(rode > 100, 'rode the moving platform (' + rode + ' frames)');
  check(bad === 0, 'no checkpoint saved while riding over the gap');
  // fall off: respawn on solid ground and stay there
  check(isSolidSpot(p.checkpoint), 'current checkpoint is on solid tiles');
  p.y = 700; p.invuln = 0; t.frame();
  t.frame(30);
  // (a standing player settles by <1px and re-snaps every other frame: that's the original physics)
  let maxFeet = 0, grounded = 0;
  for (let i = 0; i < 6; i++) { t.frame(); maxFeet = Math.max(maxFeet, p.y + p.h); if (p.onGround) grounded++; }
  check(t.game.state === 'playing' && grounded >= 3 && maxFeet <= 10 * TILE_PX + 1 && isSolidSpot({ x: p.x, y: p.y - 4 + (10 * TILE_PX - p.y - p.h) }),
    'after falling, Marmar respawns standing on solid ground (feet ' + maxFeet.toFixed(1) + ')');
}

section('diary popup shows Marmar (no hurt-blink)');
{
  const t = gotoWorld(1);
  const g = t.game, p = g.player, d = g.level.diary;
  centreOn(p, d.x, d.y); p.vy = 0; p.invuln = 4;   // invuln 4 → a blink-off frame
  t.frame();
  check(t.label() === 'scene:diary_2', 'diary open');
  let missing = 0;
  for (let i = 0; i < 8; i++) { t.calls.length = 0; t.frame(); if (!t.calls.some(c => c[0] === 'drawImage' && /marmar_/.test(c[1]))) missing++; }
  check(missing === 0, 'Marmar drawn behind the page on every frame');
}

section('hurt + nap + Gudetama pans');
{
  const t = gotoWorld(0);
  const g = t.game, p = g.player, pan = g.level.pans[0];
  // ordinary hurt: unchanged (lose one heart, respawn at the checkpoint, invulnerable)
  p.invuln = 0; const cp = { ...p.checkpoint };
  p.y = 480 + 200; p.vy = 0; t.frame();
  check(p.hearts === 2 && t.game.state === 'playing' && p.invuln > 0 && Math.abs(p.x - cp.x) < 1, 'falling in a gap: -1 heart, back at the checkpoint');
  // walk into a pan
  p.x = pan.x - 70; p.y = pan.y - p.h; p.vy = 0; p.invuln = 0;
  t.hold('ArrowRight', true);
  let k = 0; while (!pan.active && k++ < 60) t.frame();
  t.hold('ArrowRight', false); t.frame();
  check(pan.active && pan.bubble > 0, 'touching the pan wakes Gudetama (bubble shown)');
  check(Math.abs(p.checkpoint.x + p.w / 2 - pan.x) < 1 && p.checkpoint.pan === 0, 'pan sets the checkpoint');
  t.calls.length = 0; t.frame();
  check(t.texts().includes('…meh.'), 'Gudetama says "…meh."');
  t.frame(g.PAN_BUBBLE_FRAMES);
  check(pan.bubble === 0, 'bubble goes after ~1.5s');
  // the second pan says the other line
  const pan2 = g.level.pans[1];
  p.x = pan2.x - p.w / 2; p.y = pan2.y - p.h; p.vy = 0; t.frame(2);
  t.calls.length = 0; t.frame();
  check(pan2.active && !pan.active && t.texts().includes('Five more minutes.'), 'second pan: "Five more minutes."');
  check(Math.abs(p.checkpoint.x + p.w / 2 - pan2.x) < 1, 'checkpoint moves to the second pan');
  // a pan behind Marmar's progress never moves the checkpoint back
  const far = { x: pan2.x + 400, y: pan2.y - p.h - 4 };
  p.checkpoint = far;
  p.x = pan.x - p.w / 2; p.y = pan.y - p.h; t.frame(2);
  check(p.checkpoint === far, 'touching an earlier pan does not move the checkpoint backwards');
  check(!pan.active && pan2.active, 'walking back to an earlier pan does not make it look active');
  p.checkpoint = { x: pan2.x - p.w / 2, y: pan2.y - p.h - 4, pan: 1 };
  // out of hearts → nap → wake at the pan with 3 hearts
  p.hearts = 1; p.invuln = 0; p.x = 100; p.y = 480 + 200; p.vy = 0;
  t.frame();
  check(t.game.state === 'nap', 'last heart → nap');
  t.calls.length = 0; t.frame();
  check(t.texts().includes('Zzz… a nap with Gudetama'), 'nap screen: "Zzz… a nap with Gudetama"');
  for (let i = 0; i < 10; i++) { t.key('Space'); t.pressJumpButton(); }
  check(t.game.state === 'nap', 'presses do not skip the nap');
  t.frame(g.NAP_FRAMES);
  check(t.game.state === 'playing' && p.hearts === 3, 'awake: 3 hearts, playing');
  check(Math.abs(p.x + p.w / 2 - pan2.x) < 1 && Math.abs(p.y + p.h - pan2.y) < 6, 'respawned at the last Gudetama pan');
  check(g.NAP_FRAMES >= 60 && g.NAP_FRAMES <= 90, 'nap lasts ~1.2s');
  // waking somewhere without a pan: Gudetama is already there anyway
  p.checkpoint = { x: 30 * TILE_PX, y: 10 * TILE_PX - p.h - 4 };
  p.hearts = 1; p.invuln = 0; p.y = 480 + 200; t.frame(); t.frame(g.NAP_FRAMES + 1);
  check(!!g.level.napBuddy, 'no pan nearby: a napping Gudetama appears beside Marmar');
}

section('ear flutter');
{
  // original physics: vy += 0.7 each frame (max 16), whatever Jump does in the air
  const fall = (t, holdJump, frames, how) => {
    const p = t.game.player;
    p.x = 30 * TILE_PX; p.y = -200; p.vy = 0; p.vx = 0; p.onGround = false; p.invuln = 200;
    if (holdJump) (how === 'touch' ? t.holdJumpButton(true) : t.hold('Space', true));
    const vys = [];
    for (let i = 0; i < frames; i++) { t.frame(); vys.push(+p.vy.toFixed(6)); }
    if (holdJump) (how === 'touch' ? t.holdJumpButton(false) : t.hold('Space', false));
    return vys;
  };
  const expected = (n) => { const out = []; let v = 0; for (let i = 0; i < n; i++) { v = Math.min(16, v + 0.7); out.push(+v.toFixed(6)); } return out; };
  for (let w = 0; w < 5; w++) {
    const t = gotoWorld(w);
    const on = t.game.flutterEnabled();
    check(on === (w >= t.game.FLUTTER_WORLD), `world ${w + 1}: flutter ${on ? 'on' : 'off'}`);
    const free = fall(t, false, 20);
    check(JSON.stringify(free) === JSON.stringify(expected(20)), `world ${w + 1}: falling without Jump = original physics`);
    const held = fall(t, true, 20);
    if (w < 3) check(JSON.stringify(held) === JSON.stringify(expected(20)), `world ${w + 1}: holding Jump while falling changes nothing (no flutter yet)`);
    else check(Math.max(...held) <= t.game.FLUTTER_FALL + 1e-9 && held[held.length - 1] === t.game.FLUTTER_FALL, `world ${w + 1}: holding Jump caps the fall at ${t.game.FLUTTER_FALL} (max ${Math.max(...held)})`);
    if (w === 3) {
      const touch = fall(t, true, 20, 'touch');
      check(Math.max(...touch) <= t.game.FLUTTER_FALL + 1e-9, 'world 4: holding the on-screen Jump button flutters too');
      // rising is never capped: a held jump from the ground goes just as high
      const p = t.game.player;
      t.frame(200);
      check(p.onGround, 'landed');
      t.hold('Space', true); t.frame(); const v0 = p.vy; t.frame(); t.hold('Space', false);
      check(v0 < -12, 'jump take-off unchanged with flutter on (vy ' + v0 + ')');
    }
  }
  // landing from a flutter with Jump still held: no instant re-jump until Jump is let go
  {
    const t = gotoWorld(3);
    const p = t.game.player;
    p.x = 30 * TILE_PX; p.y = 4 * TILE_PX; p.vy = 0; p.onGround = false; p.invuln = 300;
    t.hold('Space', true);
    let k = 0; while (!p.onGround && k++ < 200) t.frame();
    check(p.onGround && p.jumpLatch, 'world 4: flutter landing latches Jump');
    let minVy = 0;
    for (let i = 0; i < 20; i++) { t.frame(); minVy = Math.min(minVy, p.vy); }
    check(minVy >= 0 && p.y + p.h <= 10 * TILE_PX + 1, 'still standing while Jump stays held (no bounce)');
    t.hold('Space', false); t.frame();
    check(!p.jumpLatch, 'releasing Jump clears the latch');
    t.hold('Space', true); t.frame(); const v1 = p.vy; t.frame(); const v2 = p.vy; t.hold('Space', false);
    check(Math.min(v1, v2) < -12, 'the next press jumps normally');
    // touch button the same
    p.y = 4 * TILE_PX; p.vy = 0; p.onGround = false; t.frame();
    t.holdJumpButton(true);
    k = 0; while (!p.onGround && k++ < 200) t.frame();
    t.frame(10);
    check(p.onGround && p.jumpLatch, 'holding the on-screen Jump button: no bounce after a flutter landing');
    t.holdJumpButton(false); t.frame();
    // worlds 1–3: holding Jump still bunny-hops exactly as before
    const w1 = gotoWorld(0), q = w1.game.player;
    q.x = 30 * TILE_PX; q.y = 4 * TILE_PX; q.vy = 0; q.onGround = false; q.invuln = 300;
    w1.hold('Space', true);
    k = 0; while (!q.onGround && k++ < 200) w1.frame();
    w1.frame();
    check(!q.jumpLatch && q.vy < -12, 'world 1: held Jump re-jumps on landing as before');
    w1.hold('Space', false);
  }

  // the player is told: results after Cloud Sky
  const t = gotoWorld(2);
  t.teleportToGoal(); t.frame(); t.key('Escape'); t.frame(2);
  check(t.texts().includes(t.game.UI_TEXT.flutterTip[0]), 'Cloud Sky results: "' + t.game.UI_TEXT.flutterTip[0] + '"');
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
