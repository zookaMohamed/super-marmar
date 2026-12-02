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
    drawImage: (img, ...a) => { const c = ['drawImage', img && img.src, ...a]; c.alpha = props.globalAlpha; calls.push(c); },
    setLineDash: (a) => calls.push(['setLineDash', a]),
    arc: (...a) => calls.push(['arc', ...a]),
    fillText: (t, ...a) => calls.push(['fillText', String(t), ...a]),
    fillRect: (...a) => calls.push(['fillRect', props.globalCompositeOperation || 'source-over', String(props.fillStyle), ...a]),
    measureText: (t) => ({ width: approxWidth(String(t), fontSize(props.font)) }),
    createLinearGradient: () => { const stops = []; return { addColorStop(o, c) { stops.push(c); }, toString: () => 'gradient(' + stops.join(',') + ')' }; },
    createRadialGradient: () => ({ addColorStop() {} }),
  };
  return new Proxy({}, {
    get(_, k) {
      if (k in special) return special[k];
      if (k in props) return props[k];
      return () => {};           // every other ctx method is a no-op
    },
    set(_, k, v) {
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
// fn: true runs the script inside a function wrapper and returns { step, loadLevel,
// solidAt, clearInput } as t.fn. Same code, but its top-level names are closure
// variables (Math too) instead of vm-global lookups, so the game steps ~10x faster (used by
// the reachability analyzer, which runs millions of real steps).
function boot({ art = 'load', cssW = 400, dpr, fn = false, border = 4, doc = null, winExtra = null } = {}) {
  let now = 0;
  const images = [];
  const calls = [];
  let rafQueue = [];
  const ctx = makeCtx(calls);
  const cssH = cssW * 480 / 800;
  const canvas = makeTarget({
    width: 800, height: 480, style: {},
    clientLeft: border, clientTop: border, clientWidth: cssW, clientHeight: cssH,
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: cssW + 2 * border, height: cssH + 2 * border }),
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
  if (doc) Object.defineProperties(document, Object.getOwnPropertyDescriptors(doc(document)));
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
  if (winExtra) Object.defineProperties(win, Object.getOwnPropertyDescriptors(winExtra));
  sandbox.window = win;
  sandbox.addEventListener = win.addEventListener;
  const context = vm.createContext(sandbox);
  const exported = vm.runInContext(fn ? '(function (Math) {' + SOURCE + '\n;return { step, loadLevel, solidAt, clearInput };\n})(Math)' : SOURCE,
    context, { filename: 'index.html#script' });
  const game = win.__game;
  if (!game) throw new Error('window.__game hook missing');
  settleImages(images, art);

  const api = {
    game, canvas, buttons, win, images, calls,
    fn: fn ? exported : null,
    // n animation frames, dt ms apart (default 60 Hz; e.g. 1000/120 for a 120 Hz screen)
    frame(n = 1, dt = 1000 / 60) {
      for (let i = 0; i < n; i++) {
        now += dt;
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
      const ev = { clientX: 10 + border + x * k, clientY: 20 + border + y * k, pointerId: 1, preventDefault() {} };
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
section('levels + physics identical to the original game');
{
  // pinned to the original game as it was on main before the story upgrade (not
  // 'main' itself, which will contain these changes once they merge)
  const BASELINE = 'f23a68b';
  const r = spawnSync('git', ['show', BASELINE + ':index.html'], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) {
    console.log('  (skipped: git show ' + BASELINE + ':index.html unavailable)');
  } else {
    const orig = r.stdout;
    const block = (src, start, end) => {
      const i = src.indexOf(start);
      if (i < 0) return null;
      const j = src.indexOf(end, i);
      return src.slice(i, j + end.length);
    };
    const same = (label, a, b) => check(a !== null && a === b, label + ' differs from the original (f23a68b)');
    // LEVELS: every original field of every level is unchanged, except for the
    // deliberate reachability fixes below; only the new story fields (ribbon,
    // diary, pans) may be added
    const evalLevels = (src) => {
      const b = block(src, 'const LEVELS = [', '\n];');
      return b && vm.runInNewContext('(' + b.slice('const LEVELS = '.length, -1) + ')');
    };
    const mainLv = evalLevels(orig), curLv = evalLevels(html);
    check(!!mainLv && !!curLv && mainLv.length === curLv.length, 'LEVELS: same number of levels as main');
    const NEW_FIELDS = ['ribbon', 'diary', 'pans'];
    // Reachability fixes (see 'reachability' below; Marmar's jump rises ~123.5px, i.e.
    // ~3 rows, and carries ~4 tiles). [world index, field, entry in the original (null =
    // added), entry now, why]. Anything else that differs from the original (f23a68b) still fails.
    const LEVEL_FIXES = [
      [0, 'platforms', null, [37,8,2], 'step up to [40,6,3] (heart [41,5], star [42,3]): 4 rows (160px) above the ground, nothing near'],
      [0, 'platforms', [48,7,4], [48,7,5], '[56,5,3] (heart [57,4]) was 4 tiles away: only reachable with coyote time; now a 3-tile hop'],
      [2, 'platforms', null, [7,8,2], 'step up to [10,6,3] (heart [11,5]): 4 rows above the ground'],
      [2, 'platforms', null, [17,7,2], 'step up to [20,5,3] (heart [21,4]): 5 rows above the ground'],
      [2, 'platforms', null, [46,8,2], 'step up to [50,6,3] (heart [51,5]): 4 rows above the ground'],
      [2, 'platforms', null, [63,7,2], 'step up to [66,5,3] (heart [67,4], star [67,3]): 5 rows above the ground'],
      [2, 'hearts', [60,9], [60,6], 'over gap [59,3] at row 9 it could only be caught by falling in; row 6 is on the hop across'],
      [3, 'platforms', [94,6,3], [94,7,3], '[94,6,3] was 4 rows above the ground and 5 tiles from [86,5,3]; one row lower (pickups too)'],
      [3, 'hearts', [95,5], [95,6], 'moved down with its platform'],
      [3, 'stars', [95,4], [95,5], 'moved down with its platform'],
      [4, 'platforms', [40,6,3], [40,7,3], '4 rows above the ground; a step would sit over a Gloomie or the pan, so one row lower'],
      [4, 'hearts', [41,5], [41,6], 'moved down with its platform'],
      [4, 'platforms', [104,6,3], [104,7,3], '4 rows above the ground; one row lower'],
      [4, 'hearts', [105,5], [105,6], 'moved down with its platform'],
    ];
    const withFixes = (i, k, arr) => {
      const out = arr.map(e => JSON.stringify(e));
      for (const [w, field, from, to] of LEVEL_FIXES) {
        if (w !== i || field !== k) continue;
        if (from === null) { out.push(JSON.stringify(to)); continue; }
        const at = out.indexOf(JSON.stringify(from));
        check(at >= 0, `LEVEL_FIXES: LEVELS[${i}].${k} in the original has no ${JSON.stringify(from)}`);
        if (at >= 0) out[at] = JSON.stringify(to);
      }
      return out.sort().join();
    };
    (mainLv || []).forEach((m, i) => {
      const c = curLv[i] || {};
      for (const k of Object.keys(m)) {
        if (!Array.isArray(m[k]) || !Array.isArray(c[k])) { check(JSON.stringify(m[k]) === JSON.stringify(c[k]), `LEVELS[${i}].${k} differs from the original (f23a68b)`); continue; }
        check(withFixes(i, k, m[k]) === c[k].map(e => JSON.stringify(e)).sort().join(), `LEVELS[${i}].${k} differs from the original (f23a68b) (beyond LEVEL_FIXES)`);
      }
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
    console.log('  LEVELS (plus ' + LEVEL_FIXES.length + ' reachability fixes), constants and physics functions match the original game');
  }
}

// ---------- text rules ----------
section('on-screen text');
{
  const t = boot();
  const { SCENES, SCENE_LAYOUT, CHARS, WORLDS, UI_TEXT, VIEW_W } = t.game;
  const words = (s) => s.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
  const BANNED = /\b(bad|naughty|evil|stupid|dumb|hate)\b/i;
  // Arabic: \b doesn't work for Arabic letters, so match the stems with optional
  // ال / و / ف prefixes and endings, as whole words (between spaces/punctuation).
  // (No stem is part of a name: باتز مارو, ماي ميلودي... don't match.)
  const AR_BANNED = /(^|[^\u0621-\u064A])(و|ف)?(ال)?(سيئ|سيئة|سيء|سيئون|شرير|شريرة|أشرار|غبي|غبية|أغبياء|أكره|نكره|يكره|تكره|كريه|كريهة|أحمق|حمقاء|تافه|تافهة|قبيح|قبيحة|مشاغب|مشاغبة)(ون|ين|ات)?(?![\u0621-\u064A])/;
  const STORYBOOKS = ['opening', 'finale'];   // only these may exceed 4 boxes (picture pages)
  let lines = 0;
  const checkLine = (where, ln, size, width) => {
    lines++;
    const n = words(ln), w = approxWidth(ln, size);
    check(n <= 12, `${where}: ${n} words: "${ln}"`);
    check(w <= width, `${where}: ${w.toFixed(0)}px > ${width}px: "${ln}"`);
    check(!BANNED.test(ln) && !AR_BANNED.test(ln), `${where}: unkind word: "${ln}"`);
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
  check(AR_BANNED.test('هذا سيئ!') && AR_BANNED.test('أنت غبية') && AR_BANNED.test('والشرير هنا') && !AR_BANNED.test('باتز مارو وماي ميلودي'),
    'Arabic unkind-word check works (and leaves names alone)');
  WORLDS.forEach((w, i) => {
    checkLine(`WORLDS[${i}].title`, w.title, 40, VIEW_W - 80);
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

// ---------- reachability analyzer (real game physics) ----------
// Drives the game's own step() (update() then the movers, exactly what one 60 Hz
// frame runs) from every surface Marmar can stand on, with take-off spots every
// REACH.STRIDE px and a set of input patterns (run and jump, jump then stop
// steering, jump straight up then steer, walk off an edge), and records where each
// jump lands and what it collects on the way. The rules are the fair version:
//   - no Ear Flutter: Jump is let go right after take-off (the level index also
//     stays 0, so flutterEnabled() is false even for worlds 4-5)
//   - running jumps start LEAD frames back from the spot where Jump is pressed, so
//     a press just after running off an edge gets the game's own coyote time
//     (GROUND_GRACE) exactly as in play, and no more
//   - Gloomies are left out (they can always be bopped or waited out)
//   - a pickup only counts on a jump that lands safely on something (never one that
//     ends in a gap); the goal counts as soon as it is touched
//   - comfortable: a link or pickup counts only if one input pattern works from a
//     run of consecutive take-off spots at least REACH.WINDOW px wide (a whole
//     tile: ~9 frames of running), so nothing needs pixel-perfect timing
//   - moving platforms: REACH.PHASES start phases; a run only counts if a
//     neighbouring phase gives one as wide too; a jump that never comes near a
//     mover's path is phase-independent and simulated once
//   - everything is also judged forward-only (moving right or straight up), see
//     report.fwd, so a step that only works by turning back is caught
const REACH = { STRIDE: 4, WINDOW: 40, PHASES: 12, MAX_F: 140, EDGE_RUN: 56, LEAD: 4 };
function reachStrategies() {
  const s = [{ id: 'run', jump: true, runUp: true, dir: () => 1 }, { id: 'up', jump: true, dir: () => 0, noDir: true }];
  for (const n of [8, 16, 24]) s.push({ id: 'stop' + n, jump: true, runUp: true, dir: (f) => (f < n ? 1 : 0) });
  for (const n of [6, 12, 18]) s.push({ id: 'late' + n, jump: true, dir: (f) => (f < n ? 0 : 1) });
  s.push({ id: 'walk', jump: false, dir: () => 1, edge: true });
  for (const n of [6, 12]) s.push({ id: 'walk' + n, jump: false, dir: () => 1, stopAfterLeave: n, edge: true });
  return s;
}
function analyzeReach(t, li) {
  const G = t.fn, g = t.game, p = g.player;
  const def = g.LEVELS[li];
  G.loadLevel(li);                       // levelIndex is untouched (0): Ear Flutter stays off
  const L = g.level;
  const TL = 40, PW = p.w, PH = p.h;
  L.enemies.forEach(e => { e.alive = false; e.pop = 0; });     // Gloomies can always be bopped or avoided
  if (L.diary) L.diary.got = true;                             // (collected below by geometry instead)
  if (L.ribbon) L.ribbon.got = true;
  L.pans = [];
  const goal = { x: L.goal.x, y: L.goal.y, w: L.goal.w, h: L.goal.h };
  L.goal.x = 1e9;                                              // never end the level mid-analysis
  // pickups, with the catch zones from update() / collectStoryPickups()
  const items = [];
  def.hearts.forEach(([c, r], k) => items.push({ id: 'heart ' + k + ' [' + c + ',' + r + ']', x: c * TL + 20, y: r * TL + 20, rx: 24, ry: 26 }));
  def.stars.forEach(([c, r], k) => items.push({ id: 'star ' + k + ' [' + c + ',' + r + ']', x: c * TL + 20, y: r * TL + 20, rx: 26, ry: 28 }));
  if (def.diary) items.push({ id: 'diary [' + def.diary + ']', x: def.diary[0] * TL + 20, y: def.diary[1] * TL + 20, rx: 26, ry: 30 });
  if (def.ribbon && g.WORLDS[li].ribbon) items.push({ id: 'ribbon [' + def.ribbon + ']', x: def.ribbon[0] * TL + 20, y: def.ribbon[1] * TL + 20, rx: 26, ribbon: true });
  const caught = (it, px, py) => {
    const cx = px + PW / 2, cy = py + PH / 2;
    return it.ribbon ? Math.abs(cx - it.x) < it.rx && cy < it.y + 40 : Math.abs(cx - it.x) < it.rx && Math.abs(cy - it.y) < it.ry;
  };
  const atGoal = (px, py) => px + PW > goal.x && py < goal.y + goal.h;
  // standable surfaces: runs of solid tiles with open space above, plus each mover
  const solid = (c, r) => G.solidAt(L, c, r);
  const segs = [];
  for (let r = 1; r < 12; r++) {
    let cur = null;
    for (let c = 0; c < L.cols; c++) {
      if (solid(c, r) && !solid(c, r - 1)) {
        if (cur && cur.c1 === c - 1) cur.c1 = c; else { cur = { id: 'S' + segs.length, row: r, c0: c, c1: c }; segs.push(cur); }
      }
    }
  }
  segs.forEach(s => { s.name = (s.row === 10 ? 'ground' : 'platform') + ' cols ' + s.c0 + '-' + s.c1 + ' row ' + s.row; });
  L.movers.forEach((m, k) => segs.push({ id: 'M' + k, mover: k, name: 'mover ' + k + ' (' + def.movers[k].join(',') + ')' }));
  const segAtFeet = () => {
    const feet = p.y + PH;
    for (let k = 0; k < L.movers.length; k++) {
      const m = L.movers[k];
      if (Math.abs(feet - (m.y - (m.dy || 0))) < 0.01 && p.x + PW > m.x && p.x < m.x + m.w) return segs.find(s => s.mover === k);
    }
    if (Math.abs(feet / TL - Math.round(feet / TL)) > 1e-6) return null;
    const row = Math.round(feet / TL);
    for (const c of [Math.floor(p.x / TL), Math.floor((p.x + PW - 1) / TL)]) {
      const s = segs.find(s => !('mover' in s) && s.row === row && c >= s.c0 && c <= s.c1);
      if (s) return s;
    }
    return null;
  };
  const held = { ArrowLeft: false, ArrowRight: false, Space: false };
  const setKey = (code, down) => { if (held[code] !== down) { held[code] = down; t.hold(code, down); } };
  const setMovers = (phase) => L.movers.forEach(m => {
    m.t = phase; m.dx = 0; m.dy = 0;
    if (m.axis === 'x') m.x = m.homeX + Math.sin(m.t) * m.range; else m.y = m.homeY + Math.sin(m.t) * m.range;
  });
  // where each mover can ever be (a jump that never comes near one doesn't depend on its phase)
  const moverBox = L.movers.map(m => m.axis === 'x'
    ? { x0: m.homeX - m.range, x1: m.homeX + m.range + m.w, y0: m.homeY, y1: m.homeY + m.h }
    : { x0: m.homeX, x1: m.homeX + m.w, y0: m.homeY - m.range, y1: m.homeY + m.range + m.h });
  // one jump: returns { land: seg|null, items: Set, goal }
  function sim(from, x0, strat, d, phase) {
    setKey('ArrowLeft', false); setKey('ArrowRight', false); setKey('Space', false); G.clearInput();
    setMovers(phase);
    const feet0 = 'mover' in from ? L.movers[from.mover].y : from.row * TL;
    const lead = strat.runUp ? REACH.LEAD : 0;
    p.x = x0 - d * lead * 4.5; p.y = feet0 - PH; p.vx = 0; p.vy = 0; p.onGround = true; p.airFrames = 0;
    p.jumpLatch = false; p.fluttering = false; p.invuln = 0; p.hearts = 99;
    const got = new Set(); let touched = false, goalHit = false, airRun = 0, wasAir = false, left = -1;
    const near = items.filter(it => Math.abs(it.x - x0) < 420);
    for (let f = 0; f < REACH.MAX_F + lead; f++) {
      let dir = f < lead ? d : strat.dir(f - lead) * d;
      if (strat.stopAfterLeave && left >= 0 && f - left >= strat.stopAfterLeave) dir = 0;
      setKey('ArrowRight', dir > 0); setKey('ArrowLeft', dir < 0);
      setKey('Space', strat.jump && f === lead);
      G.step();
      if (g.state !== 'playing') throw new Error('analyzer: left the playing state in ' + def.name);
      for (const it of near) if (!got.has(it.id) && caught(it, p.x, p.y)) got.add(it.id);
      if (!goalHit && atGoal(p.x, p.y)) goalHit = true;
      if (!touched) touched = moverBox.some(b => p.x + PW > b.x0 - 8 && p.x < b.x1 + 8 && p.y + PH > b.y0 - 24 && p.y < b.y1 + 24);
      if (p.y > 480) return { land: null, got, goal: goalHit, touched };
      if (!p.onGround) { if (++airRun >= 2) { wasAir = true; if (left < 0) left = f; } continue; }
      airRun = 0;
      const s = segAtFeet();
      if (s && (s !== from || wasAir)) return { land: s, got, goal: goalHit, touched };
    }
    return { land: segAtFeet(), got, goal: goalHit, touched };
  }
  // where Jump can be pressed: spots still standing on the surface (nothing solid in
  // the way); for a run-up, the spot LEAD frames back must be one, and the press
  // itself may come up to LEAD frames after running off the edge
  function spots(from, phase, strat, d) {
    const out = [];
    const back = strat && strat.runUp ? d * REACH.LEAD * 4.5 : 0;
    let lo, hi, ok;
    if ('mover' in from) {
      setMovers(phase);
      const m = L.movers[from.mover];
      lo = m.x - PW + 1; hi = m.x + m.w - 1;
      ok = (x) => x + PW > m.x && x < m.x + m.w;
    } else {
      lo = from.c0 * TL - PW + 1; hi = (from.c1 + 1) * TL - 1;
      ok = (x) => {
        if (x < lo || x > hi || x < 0 || x + PW > L.pixWidth) return false;
        for (let c = Math.floor(x / TL); c <= Math.floor((x + PW - 1) / TL); c++) if (solid(c, from.row - 1)) return false;
        return true;
      };
    }
    if (back > 0) hi += back; else lo += back;
    for (let x = Math.ceil(lo); x <= hi; x += REACH.STRIDE) if (ok(x - back)) out.push(x);
    return out;
  }
  // best contiguous run (px) per target: best over every way found, bestFwd over
  // forward ones only (moving right, or straight up: never turning back to the left)
  const best = new Map(), bestFwd = new Map();     // key 'from>to' / 'from>item' / 'from>goal' → { run, how }
  const bump = (key, run, how, fwd) => {
    for (const m of fwd ? [best, bestFwd] : [best]) { const b = m.get(key); if (!b || run > b.run) m.set(key, { run, how }); }
  };
  const strategies = reachStrategies();
  function explore(from) {
    const all = spots(from, 0, null, 1);
    const nPh = L.movers.length ? REACH.PHASES : 1;
    const cache = new Map();       // phase-0 results of jumps that never came near a mover
    const perPhase = new Map();    // 'strat|d' → Map(target → [best run in each phase])
    for (let ph = 0; ph < nPh; ph++) {
      const phase = ph * 2 * Math.PI / REACH.PHASES;
      for (const strat of strategies) for (const d of strat.noDir ? [1] : [1, -1]) {
        let use = spots(from, phase, strat, d);
        if (strat.edge) {      // walking off: only start near the edge being walked to
          if ('mover' in from) continue;
          const edgeX = d > 0 ? (from.c1 + 1) * TL : from.c0 * TL - PW;
          use = use.filter(x => Math.abs(x - edgeX) <= REACH.EDGE_RUN);
        }
        const sk = strat.id + '|' + d;
        if (!perPhase.has(sk)) perPhase.set(sk, new Map());
        const sweep = perPhase.get(sk);
        const runs = new Map();    // target → current run length (samples)
        const flush = (k) => {
          const n = runs.get(k); runs.delete(k);
          if (!sweep.has(k)) sweep.set(k, new Array(nPh).fill(0));
          sweep.get(k)[ph] = Math.max(sweep.get(k)[ph], n * REACH.STRIDE);
        };
        for (const x of use) {
          const ck = strat.id + d + ':' + x;
          let r = ph > 0 && !('mover' in from) ? cache.get(ck) : null;
          if (!r) { r = sim(from, x, strat, d, phase); if (ph === 0 && !r.touched) cache.set(ck, r); }
          const hits = new Set();
          if (r.land) { hits.add(from.id + '>' + r.land.id); r.got.forEach(id => hits.add(from.id + '>' + id)); }
          if (r.goal) hits.add(from.id + '>goal');
          for (const k of [...runs.keys()]) if (!hits.has(k)) flush(k);
          hits.forEach(k => runs.set(k, (runs.get(k) || 0) + 1));
        }
        for (const k of [...runs.keys()]) flush(k);
      }
    }
    // with movers, a run only counts if a neighbouring start phase gives one at least as
    // wide too (min over two adjacent phase samples), so no lucky single phase passes
    for (const [sk, sweep] of perPhase) {
      const [id, d] = sk.split('|');
      for (const [k, arr] of sweep) {
        let run = 0, at = 0;
        for (let ph = 0; ph < nPh; ph++) {
          const v = nPh === 1 ? arr[0] : Math.min(arr[ph], Math.max(arr[(ph + 1) % nPh], arr[(ph + nPh - 1) % nPh]));
          if (v > run) { run = v; at = ph; }
        }
        if (run > 0) bump(k, run, id + (d > 0 ? ' R' : ' L') + (nPh > 1 ? ' ph' + at : ''), +d > 0);
      }
    }
    // standing / walking along the surface (catches ground-level pickups)
    if (!('mover' in from)) {
      for (const x of all) {
        for (const it of items) if (caught(it, x, from.row * TL - PH)) bump(from.id + '>' + it.id, 9999, 'walk along', true);
        if (atGoal(x, from.row * TL - PH)) bump(from.id + '>goal', 9999, 'walk along', true);
      }
    }
  }
  const startSeg = segs.find(s => s.row === 10 && def.start[0] >= s.c0 && def.start[0] <= s.c1);
  const done = new Set();
  // explore everything reachable at all (comfortably or not) so "tight" spots are reported too
  const queue = [startSeg];
  while (queue.length) {
    const s = queue.shift();
    if (done.has(s.id)) continue;
    done.add(s.id); explore(s);
    for (const [k] of best) {
      const [a, b] = k.split('>');
      if (a !== s.id) continue;
      const to = segs.find(x => x.id === b);
      if (to && !done.has(to.id)) queue.push(to);
    }
  }
  setKey('ArrowLeft', false); setKey('ArrowRight', false); setKey('Space', false); G.clearInput();
  const isSeg = (id) => segs.some(s => s.id === id);
  const segById = (id) => segs.find(s => s.id === id);
  const targets = items.map(it => it.id).concat(['goal']);
  // the comfortable graph over one set of runs (all ways, or forward-only)
  function view(runsMap) {
    const edges = (minRun) => {
      const adj = new Map();
      for (const [k, v] of runsMap) {
        if (v.run < minRun) continue;
        const [a, b] = k.split('>');
        if (!adj.has(a)) adj.set(a, []);
        adj.get(a).push(b);
      }
      return adj;
    };
    const closure = (adj) => {
      const seen = new Set([startSeg.id]), todo = [startSeg.id];
      while (todo.length) { const a = todo.pop(); for (const b of adj.get(a) || []) if (!seen.has(b) && isSeg(b)) { seen.add(b); todo.push(b); } }
      return seen;
    };
    const comfy = closure(edges(REACH.WINDOW)), any = closure(edges(1));
    const v = { comfy, any };
    v.status = (target) => {        // 'ok' | 'tight' | 'unreachable', with the best way found
      let bestC = null, bestA = null;
      for (const [k, r] of runsMap) {
        const [a, b] = k.split('>');
        if (b !== target) continue;
        if (comfy.has(a) && (!bestC || r.run > bestC.run)) bestC = { from: a, run: r.run, how: r.how };
        if (any.has(a) && (!bestA || r.run > bestA.run)) bestA = { from: a, run: r.run, how: r.how };
      }
      if (bestC && bestC.run >= REACH.WINDOW) return { s: 'ok', via: bestC };
      if (bestA) return { s: 'tight', via: bestA };
      return { s: 'unreachable' };
    };
    // surfaces from which the goal can't be reached comfortably (dead ends)
    const adjC = edges(REACH.WINDOW);
    const canFinish = (id) => {
      const seen = new Set([id]), todo = [id];
      while (todo.length) {
        const a = todo.pop();
        if ((runsMap.get(a + '>goal') || { run: 0 }).run >= REACH.WINDOW) return true;
        for (const b of adjC.get(a) || []) if (!seen.has(b) && isSeg(b)) { seen.add(b); todo.push(b); }
      }
      return false;
    };
    v.deadEnds = [...comfy].filter(id => !canFinish(id));
    // every gap: the ground right after it is comfortably reachable
    v.gaps = def.gaps.map(([s, n]) => {
      const after = segs.find(x => x.row === 10 && x.c0 === s + n);
      return { gap: [s, n], ok: !!after && comfy.has(after.id) };
    });
    v.surfaceStatus = segs.map(s => ({ s, st: comfy.has(s.id) ? 'ok' : any.has(s.id) ? 'tight' : 'unreachable' }));
    return v;
  }
  const report = Object.assign(view(best), { world: def.name, segs, best, bestFwd, items, startSeg, segById, targets });
  report.fwd = view(bestFwd);      // the same, using forward (rightward / straight-up) moves only
  return report;
}

section('reachability: every pickup and goal, real physics, no flutter');
{
  // the catch zones the analyzer uses are the game's own
  for (const src of [
    'Math.abs((player.x+player.w/2) - h.x) < 24 && Math.abs((player.y+player.h/2) - h.y) < 26',
    'Math.abs((player.x+player.w/2) - s.x) < 26 && Math.abs((player.y+player.h/2) - s.y) < 28',
    'Math.abs(cx - r.x) < 26 && cy < r.y + 40',
    'Math.abs(cx - d.x) < 26 && Math.abs(cy - d.y) < 30',
    'player.x + player.w > g.x && player.y < g.y + g.h',
  ]) check(SOURCE.includes(src), 'analyzer catch zone matches the game: ' + src);
  const T = gotoWorld(0, { fn: true });
  // the fast (function-wrapped) boot steps exactly like the real one: same jump, frame by frame
  {
    const real = gotoWorld(0);
    const trace = (t, stepFn) => {
      const p = t.game.player, out = [];
      t.game.level.enemies.forEach(e => { e.alive = false; });
      p.x = 14 * TILE_PX - 70; p.y = 10 * TILE_PX - p.h; p.vx = 0; p.vy = 0; p.onGround = true; p.airFrames = 0; p.invuln = 0;
      t.hold('ArrowRight', true); t.hold('Space', true); stepFn(); t.hold('Space', false);
      for (let i = 0; i < 40; i++) { stepFn(); out.push(p.x.toFixed(3) + ',' + p.y.toFixed(3)); }
      t.hold('ArrowRight', false);
      return out.join(' ');
    };
    const a = trace(real, () => real.frame()), b = trace(T, () => T.fn.step());
    check(a === b, 'fast boot jump trace = real frame() jump trace');
    // and the jump rises the ~123.5px the level design has to respect
    const p = T.game.player; T.fn.loadLevel(0);
    p.x = 4 * TILE_PX; p.y = 10 * TILE_PX - p.h; p.vy = 0; p.onGround = true; p.airFrames = 0;
    T.hold('Space', true); T.fn.step(); T.hold('Space', false);
    let top = p.y; for (let i = 0; i < 40; i++) { T.fn.step(); top = Math.min(top, p.y); }
    check(Math.abs((10 * TILE_PX - p.h - top) - 123.5) < 0.01, 'max jump rise is 123.5px (got ' + (10 * TILE_PX - p.h - top).toFixed(2) + ')');
    T.fn.clearInput();
  }
  // the analyzer catches the original bug: world 1's [40,6,3] (heart + star) as on main
  {
    const L0 = T.game.LEVELS[0], save = L0.platforms;
    L0.platforms = [[14,7,3],[20,5,3],[40,6,3],[48,7,4],[56,5,3]];
    const R = analyzeReach(T, 0);
    L0.platforms = save;
    check(R.status('heart 4 [41,5]').s === 'unreachable' && R.status('star 0 [42,3]').s === 'unreachable',
      'analyzer flags main\'s world 1 [40,6,3] heart + star as unreachable');
    check(R.status('heart 6 [57,4]').s === 'tight', 'analyzer flags main\'s world 1 [56,5,3] heart as tight (coyote-time only)');
  }
  // Forward route: everything must also be reachable moving right (or straight up)
  // only, so no step relies on turning back. The original game has three hop-up-
  // and-back spots (a step after a platform, jump back left onto it); they're fine
  // as they are and listed here, so nothing new like them slips in unnoticed.
  const BACK_HOPS = { 1: ['platform cols 16-18 row 6', 'heart 1 [17,5]'], 3: ['platform cols 8-10 row 6', 'heart 1 [9,5]'],
                      4: ['platform cols 10-12 row 6', 'heart 1 [11,5]'] };
  const backOnly = [];
  let nTargets = 0;
  T.game.LEVELS.forEach((def, li) => {
    const R = analyzeReach(T, li);
    const allowBack = BACK_HOPS[li] || [];
    const fwdOk = (name, st) => {
      if (st === 'ok') { check(!allowBack.includes(name), `${def.name}: BACK_HOPS entry "${name}" is reachable going forward now: drop it`); return; }
      if (allowBack.includes(name)) backOnly.push(def.name.split('. ')[1] + ' ' + name);
      else check(false, `${def.name}: ${name} is only reachable by turning back (forward: ${st})`);
    };
    for (const id of R.targets) {
      const r = R.status(id); nTargets++;
      check(r.s === 'ok', `${def.name}: ${id} is ${r.s}` + (r.via ? ` (best: ${r.via.run}px run from ${R.segById(r.via.from).name}, ${r.via.how})` : ''));
      fwdOk(id, R.fwd.status(id).s);
    }
    R.segs.forEach((s, k) => fwdOk(s.name, R.fwd.surfaceStatus[k].st));
    for (const { s, st } of R.surfaceStatus) check(st === 'ok', `${def.name}: ${s.name} is ${st}`);
    for (const gp of R.gaps) check(gp.ok, `${def.name}: gap [${gp.gap}] can be crossed comfortably`);
    for (const id of R.deadEnds) check(false, `${def.name}: from ${R.segById(id).name} the goal can't be reached comfortably`);
  });
  console.log('  ' + nTargets + ' pickups/goals reachable with a ≥' + REACH.WINDOW + 'px take-off window, every surface and gap too, no dead ends');
  console.log('  reachable only by hopping back (original design): ' + backOnly.join('; '));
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
  check(t0.label() === 'levelcomplete:0' && t0.texts().includes('وجدتِ الشريطة الحمراء!'), 'results then say it was found');
  // any height in its column catches it (even far above the screen top)
  centreOn(p, r.x, -60); p.vy = 0; p.invuln = 60;
  t.frame();
  check(r.got && !r.viaGoal && g.progress.ribbons[0] === true, 'ribbon collected (even high above it)');
  check(g.level.fx.some(f => f.kind === 'bloom') && g.level.fx.some(f => f.kind === 'text' && f.text === 'الشريطة الحمراء!'), 'bloom ring + "الشريطة الحمراء!" (Red Ribbon!) popup');
  t.frame(g.BLOOM_FRAMES + 5);
  check(g.worldColour === 1, 'world blooms to full colour (got ' + g.worldColour + ')');
  t.teleportToGoal(); t.frame(); t.key('Escape'); t.frame(3);
  check(t.label() === 'levelcomplete:0', 'results');
  check(t.texts().includes('وجدتِ الشريطة الحمراء!'), 'results screen says "وجدتِ الشريطة الحمراء!" (Red Ribbon found!)');
}

section('grey to colour');
{
  const t = gotoWorld(0);
  const g = t.game, hearts = g.level.hearts;
  check(Math.abs(g.worldColour - g.GLOOM_START) < 1e-9 && g.GLOOM_START <= 0.2, 'world starts ~85% grey (colour ' + g.worldColour + ')');
  // The Gloom washes out the world's own colours (no full-screen blend pass):
  // each colour keeps its luminance and loses (1 - colour) of its colour, plus a
  // soft haze — the same maths as the old 'saturation' overlay at that alpha.
  const expectTint = (hex, grey) => {
    const q = Math.round(grey * 100) / 100, h = q * 0.18, haze = [214, 210, 224];
    const n = parseInt(hex.slice(1), 16), c = [n >> 16, (n >> 8) & 255, n & 255];
    const lum = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
    return '#' + c.map((v, i) => { v += (lum - v) * q; v += (haze[i] - v) * h; return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'); }).join('');
  };
  check(g.tint('#caa6e0', 0) === '#caa6e0' && g.tint('#caa6e0', 0.004) === '#caa6e0', 'tint: no grey → the colour itself');
  check(g.tint('#caa6e0', 0.85) === expectTint('#caa6e0', 0.85), 'tint matches the saturation-blend maths (' + g.tint('#caa6e0', 0.85) + ')');
  const spread = (hex) => { const n = parseInt(hex.slice(1), 16), c = [n >> 16, (n >> 8) & 255, n & 255]; return Math.max(...c) - Math.min(...c); };
  check(spread(g.tint('#ff5fa6', 0.85)) < spread('#ff5fa6') * 0.3, '85% grey: hot pink is nearly grey');
  check(g.tint('rgba(255,255,255,0.5)', 0.85) === 'rgba(' + expectTint('#ffffff', 0.85).slice(1).match(/../g).map(x => parseInt(x, 16)).join(',') + ',0.5)', 'tint keeps alpha on rgba colours');
  const fills = () => t.calls.filter(c => c[0] === 'fillRect').map(c => c[2]);
  g.player.invuln = 0;                     // not blinking, so Marmar is drawn this frame
  t.calls.length = 0; t.frame();
  let f = fills();
  check(!t.calls.some(c => c[0] === 'fillRect' && c[1] !== 'source-over'), 'no blend-mode fill at all (no saturation overlay)');
  check(!f.some(c => /^rgba\((128,128,128|214,210,224),/.test(c)), 'no full-screen grey overlay fill');
  check(f.includes(expectTint('#caa6e0', 0.85)) && !f.includes('#caa6e0'), 'ground tiles drawn 85% grey');
  const skyTop = t.calls.find(c => c[0] === 'fillRect' && c[4] === 0 && c[5] === 800);
  const skyBot = t.calls.filter(c => c[0] === 'fillRect' && c[5] === 800 && c[4] + c[6] === 480 && c[4] > 0)[0];
  check(!!skyTop && skyTop[2] === expectTint('#bfe9ff', 0.85) && !!skyBot && skyBot[2] === expectTint('#eafaff', 0.85), 'sky blends between its 85%-grey top and bottom colours');
  // Marmar, the friend and the HUD stay in full colour
  const iMarmar = t.calls.findIndex(c => c[0] === 'drawImage' && /marmar_/.test(c[1]));
  check(iMarmar > 0 && t.texts().some(x => /^النقاط /.test(x)), 'Marmar (painted art) and the HUD drawn');
  check(f.includes('#ff5fa6') && !f.includes(expectTint('#ff5fa6', 0.85)), 'HUD hearts keep their full pink');
  // a Gloomie on screen: its palette is grey-tinted
  const e = g.level.enemies[0]; g.player.x = e.x - 200; g.player.invuln = 999; t.calls.length = 0; t.frame(); f = fills();
  check(f.includes(expectTint('#bdb7c9', 0.85)) && !f.includes('#bdb7c9'), 'Gloomies are washed out with the world');
  g.player.x = g.level.start.x; g.player.y = g.level.start.y; t.frame(30);
  // half the hearts → halfway to 70%
  const half = Math.floor(hearts.length / 2);
  for (let k = 0; k < half; k++) hearts[k].got = true;
  const want = g.GLOOM_START + (g.GLOOM_HEARTS - g.GLOOM_START) * half / hearts.length;
  check(Math.abs(g.colourTarget() - want) < 1e-9, `target with ${half}/${hearts.length} hearts = ${want.toFixed(3)}`);
  t.frame(60);
  check(Math.abs(g.worldColour - want) < 1e-9, 'displayed colour eases to it (' + g.worldColour.toFixed(3) + ')');
  t.calls.length = 0; t.frame();
  check(fills().includes(expectTint('#caa6e0', 1 - want)), 'tiles drawn at that grey amount');
  hearts.forEach(h => { h.got = true; });
  t.frame(60);
  check(Math.abs(g.worldColour - g.GLOOM_HEARTS) < 1e-9 && g.GLOOM_HEARTS >= 0.55 && g.GLOOM_HEARTS <= 0.65, 'every heart → ~60% colour, no more');
  // ribbon → full colour, no overlay at all
  const r = g.level.ribbon, p = g.player;
  centreOn(p, r.x, r.y); p.invuln = 60; t.frame(g.BLOOM_FRAMES + 2);
  check(g.worldColour === 1, 'ribbon → 100% colour');
  t.calls.length = 0; t.frame();
  check(fills().includes('#caa6e0') && fills().includes('#bfe9ff') && fills().includes('#eafaff'), 'full colour: tiles and sky in their own colours');
  // castle: hearts restore up to 70%, no ribbon
  const c = gotoWorld(4);
  c.game.level.hearts.forEach(h => { h.got = true; });
  c.frame(80);
  check(c.game.level.ribbon === null && Math.abs(c.game.worldColour - c.game.GLOOM_HEARTS) < 1e-9, 'castle: no ribbon, hearts restore up to 60%');
  // the same through the 2x high-DPI transform
  const hd = gotoWorld(0, { cssW: 472, dpr: 3 });
  hd.calls.length = 0; hd.frame();
  check(hd.game.renderScale === 2 && hd.calls.some(c => c[0] === 'fillRect' && c[2] === expectTint('#caa6e0', 0.85)), '2x backing: world drawn grey the same way');
}

section('diary page: popup pauses the level, resumes exactly');
{
  const t = gotoWorld(1);
  const g = t.game, p = g.player, d = g.level.diary;
  check(!!d && !d.got && g.diaryCount() === 0, 'world 2 diary page waiting');
  t.calls.length = 0; t.frame();
  check(t.texts().includes('x0'), 'HUD shows x0 diary pages');
  // airFrames: a mid-air jump (teleported there, so not within the ground grace)
  centreOn(p, d.x, d.y + 6); p.vy = -3; p.vx = 0; p.invuln = 0; p.airFrames = 99;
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
  check(t.texts().includes('الشكوى رقم 2') && t.texts().includes('يوميات كورومي السرية'), 'page shows "الشكوى رقم 2" (Grievance No. 2) in the diary style');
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
    const title = g.WORLDS[i].title;   // the name shown in the pill (LEVELS[i].name is the English id)
    const nameW = approxWidth(title, 16) + 24, pillLeft = 800 - nameW - 10;
    // hudLayout with score 99999 and 5 pages: 168 + w('النقاط 99999') + 22 + 14 + w('x5') + 10 (+52)
    const score = g.UI_TEXT.score[0].replace('{n}', 99999);
    const right = 168 + approxWidth(score, 18) + 22 + 14 + approxWidth('x5', 18) + 10 + (g.WORLDS[i].ribbon ? 52 : 0);
    check(right + 8 <= pillLeft, `HUD (right ${right.toFixed(0)}) clear of "${title}" pill (${pillLeft.toFixed(0)})`);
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
  check(t.game.state === 'win' && t.texts().includes('صفحات اليوميات: 2/5'), 'win screen: "صفحات اليوميات: 2/5" (Diary pages: 2/5) (got ' + t.texts().filter(s => /اليوميات/.test(s)).join(',') + ')');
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
  check(b.game.SCENES.diary_bonus.pages[0].name === 'هذه ليست شكوى', 'bonus page is the "هذه ليست شكوى" (NOT a grievance) page');
  b.calls.length = 0; b.frame();
  check(b.texts().some(s => s.startsWith('صفحات اليوميات: 5/5')), 'win screen: "صفحات اليوميات: 5/5" (Diary pages: 5/5)');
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
  check(t.texts().includes('…لا يهم.'), 'Gudetama says "…لا يهم." (…meh.)');
  t.frame(g.PAN_BUBBLE_FRAMES);
  check(pan.bubble === 0, 'bubble goes after ~1.5s');
  // the second pan says the other line
  const pan2 = g.level.pans[1];
  p.x = pan2.x - p.w / 2; p.y = pan2.y - p.h; p.vy = 0; t.frame(2);
  t.calls.length = 0; t.frame();
  check(pan2.active && !pan.active && t.texts().includes('خمس دقائق أخرى.'), 'second pan: "خمس دقائق أخرى." (Five more minutes.)');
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
  check(t.texts().includes('Zzz… قيلولة مع غوديتاما'), 'nap screen: "Zzz… قيلولة مع غوديتاما" (a nap with Gudetama)');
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
  // (airFrames = 99: teleported high into the air, not just stepped off a ledge,
  // so the GROUND_GRACE coyote jump doesn't apply)
  const fall = (t, holdJump, frames, how) => {
    const p = t.game.player;
    p.x = 30 * TILE_PX; p.y = -200; p.vy = 0; p.vx = 0; p.onGround = false; p.airFrames = 99; p.invuln = 200;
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
    p.x = 30 * TILE_PX; p.y = 4 * TILE_PX; p.vy = 0; p.onGround = false; p.airFrames = 99; p.invuln = 300;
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
    p.y = 4 * TILE_PX; p.vy = 0; p.onGround = false; p.airFrames = 99; t.frame();
    t.holdJumpButton(true);
    k = 0; while (!p.onGround && k++ < 200) t.frame();
    t.frame(10);
    check(p.onGround && p.jumpLatch, 'holding the on-screen Jump button: no bounce after a flutter landing');
    t.holdJumpButton(false); t.frame();
    // worlds 1–3: holding Jump still bunny-hops exactly as before
    const w1 = gotoWorld(0), q = w1.game.player;
    q.x = 30 * TILE_PX; q.y = 4 * TILE_PX; q.vy = 0; q.onGround = false; q.airFrames = 99; q.invuln = 300;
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


// ---------- steady pose, jump input, fixed timestep, gentle blink ----------
// Ground tiles in world i where Marmar can walk `len` columns right from `col`
// without gaps or anything at head height; returns the first such column.
function flatRun(g, len) {
  const L = g.level;
  for (let c = 3; c + len < L.cols; c++) {
    let ok = true;
    for (let k = 0; k <= len && ok; k++) {
      ok = L.solid[10][c + k] && !L.solid[9][c + k] && !L.solid[8][c + k] && !L.solid[7][c + k];
    }
    if (ok) return c;
  }
  return -1;
}
function quietLevel(g) {               // no Gloomies or pickups getting in the way
  g.level.enemies.forEach(e => { e.alive = false; e.pop = 0; });
  g.level.hearts.forEach(h => { h.got = true; });
  g.level.stars.forEach(s => { s.got = true; });
  if (g.level.diary) g.level.diary.got = true;
  if (g.level.ribbon) g.level.ribbon.got = true;
  g.level.colour = 1;
  g.level.pans.forEach(p => { p.x = -9999; });
}
// which Marmar sprite was drawn this frame (null if none), plus every art src drawn
function marmarDrawn(t) {
  const imgs = t.calls.filter(c => c[0] === 'drawImage');
  const m = imgs.filter(c => /marmar_/.test(c[1]));
  return { pose: m.length ? /marmar_(\w+)\.png/.exec(m[0][1])[1] : null, count: m.length, alpha: m.length ? m[0].alpha : null,
           srcs: imgs.map(c => c[1]).join('|'), y: m.length ? m[0][m[0].length - 3] : null };
}
const changes = (arr) => arr.reduce((n, v, i) => n + (i > 0 && v !== arr[i - 1] ? 1 : 0), 0);

section('sky bands: a smooth blend without a gradient fill');
{
  const t = gotoWorld(3);                  // Starry Night: the biggest top-bottom difference
  quietLevel(t.game);
  t.calls.length = 0; t.frame();
  const bands = t.calls.filter(c => c[0] === 'fillRect' && c[3] === 0 && c[5] === 800 && c[6] < 480);
  let y = 0, maxStep = 0, ok = true;
  const rgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
  bands.forEach((b, i) => {
    if (b[4] !== y || !Number.isInteger(b[6])) ok = false;
    y = b[4] + b[6];
    if (i) { const p = rgb(bands[i - 1][2]), c = rgb(b[2]); maxStep = Math.max(maxStep, ...c.map((v, k) => Math.abs(v - p[k]))); }
  });
  check(ok && y === 480, 'sky bands tile 0..480 with whole-pixel edges (' + bands.length + ' bands)');
  check(bands[0][2] === '#3b2d6b' && bands[bands.length - 1][2] === '#6b5aa3', 'from the theme top colour to the bottom colour');
  check(maxStep <= 1, 'neighbouring bands at most one colour level apart (max ' + maxStep + ')');
}

section('steady pose: no sprite flip-flop');
{
  const t = gotoWorld(0);
  const g = t.game, p = g.player;
  quietLevel(g);
  const c0 = flatRun(g, 18);
  check(c0 > 0, 'found a flat stretch in world 1 (col ' + c0 + ')');
  p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0; p.invuln = 0;
  t.frame(20);
  // the original physics still flicker onGround while standing (evidence of the cause)
  const og = [];
  for (let i = 0; i < 10; i++) { t.frame(); og.push(p.onGround); }
  check(changes(og) >= 8, 'standing: raw onGround alternates every frame (physics unchanged): ' + og.map(Number).join(''));
  // standing still for 120 frames: always idle, same art set every frame
  const stand = [], srcs = new Set(), counts = new Set();
  for (let i = 0; i < 120; i++) { t.calls.length = 0; t.frame(); const d = marmarDrawn(t); stand.push(d.pose); srcs.add(d.srcs); counts.add(d.count); }
  check(stand.every(x => x === 'idle'), 'standing: idle on all 120 frames (' + [...new Set(stand)].join(',') + ')');
  check(srcs.size === 1 && counts.size === 1 && counts.has(1), 'standing: the same art (Marmar + friend etc.) drawn every frame, Marmar exactly once');
  // walking right for 120 frames: side on every frame, smooth bob (no 0/1.5px jitter)
  t.hold('ArrowRight', true);
  const walk = [], ys = [];
  for (let i = 0; i < 120; i++) { t.calls.length = 0; t.frame(); const d = marmarDrawn(t); walk.push(d.pose); ys.push(d.y); }
  t.hold('ArrowRight', false);
  check(walk.every(x => x === 'side'), 'walking: side on all 120 frames (changes ' + changes(walk) + ')');
  check(p.walkAnim > 30, 'walk animation keeps running while walking (walkAnim ' + p.walkAnim.toFixed(1) + ')');
  let maxStep = 0;
  for (let i = 2; i < ys.length; i++) maxStep = Math.max(maxStep, Math.abs(ys[i] - ys[i - 1]));
  check(maxStep < 1.2, 'walking: drawn height changes smoothly frame to frame (max step ' + maxStep.toFixed(2) + 'px)');
  // stop: back to idle once, then steady
  const stop = [];
  for (let i = 0; i < 30; i++) { t.calls.length = 0; t.frame(); stop.push(marmarDrawn(t).pose); }
  check(changes(stop) === 0 && stop[0] === 'idle', 'stopping: idle and stays idle');
  // jump: jump pose at once, float on the way down, idle after landing, each change once
  t.hold('Space', true); t.calls.length = 0; t.frame(); const first = marmarDrawn(t).pose; t.hold('Space', false);
  const air = [first];
  for (let i = 0; i < 60; i++) { t.calls.length = 0; t.frame(); air.push(marmarDrawn(t).pose); }
  check(first === 'jump', 'jump pose on the take-off frame');
  check(changes(air) === 2 && air[air.length - 1] === 'idle' && air.includes('float'), 'jump → float → idle, no flicker (' + changes(air) + ' changes)');
  // walking off a ledge: float after a few frames (not instantly, not never)
  {
    const t2 = gotoWorld(0), g2 = t2.game, q = g2.player;
    quietLevel(g2);
    const L = g2.level; let gap = -1;
    for (let c = 4; c < L.cols - 3; c++) if (L.solid[10][c - 1] && !L.solid[10][c] && !L.solid[10][c + 1]) { gap = c; break; }
    q.x = gap * TILE_PX - q.w - 30; q.y = 10 * TILE_PX - q.h; q.vy = 0; q.invuln = 0;
    t2.frame(10);
    t2.hold('ArrowRight', true);
    const seq = [];
    for (let i = 0; i < 28; i++) { t2.calls.length = 0; t2.frame(); seq.push(marmarDrawn(t2).pose); }   // (before the fall ends in a respawn)
    t2.hold('ArrowRight', false);
    check(changes(seq) === 1 && seq[0] === 'side' && seq[seq.length - 1] === 'float', 'walking off a ledge: side → float once (' + seq.join(',') + ')');
  }
  // riding a moving platform for 120 frames: steady idle
  {
    const t3 = gotoWorld(3), g3 = t3.game, q = g3.player, m = g3.level.movers[0];
    quietLevel(g3);
    q.x = m.x + m.w / 2 - q.w / 2; q.y = m.y - q.h; q.vy = 0; q.invuln = 0;
    t3.frame(5);
    const ride = []; let on = 0;
    for (let i = 0; i < 120; i++) { t3.calls.length = 0; t3.frame(); ride.push(marmarDrawn(t3).pose); if (Math.abs(q.y + q.h - m.y) < 3) on++; }
    check(on > 100, 'stayed on the mover (' + on + ' frames)');
    check(ride.every(x => x === 'idle'), 'riding a mover: idle on all 120 frames (changes ' + changes(ride) + ')');
  }
  // world 4: standing with Jump held after a flutter landing: no flutter puffs flickering
  {
    const t4 = gotoWorld(3), g4 = t4.game, q = g4.player;
    quietLevel(g4);
    const c4 = flatRun(g4, 4);
    q.x = c4 * TILE_PX + 4; q.y = 6 * TILE_PX; q.vy = 0; q.onGround = false; q.airFrames = 99; q.invuln = 0;
    t4.hold('Space', true);
    let k = 0; while (!q.onGround && k++ < 200) t4.frame();
    const puffs = [], poses = [];
    for (let i = 0; i < 40; i++) {
      t4.calls.length = 0; t4.frame(); poses.push(marmarDrawn(t4).pose);
      puffs.push(t4.calls.filter(c => c[0] === 'arc').length);
    }
    t4.hold('Space', false);
    check(q.jumpLatch && poses.every(x => x === 'idle'), 'flutter landing with Jump held: steady idle (' + [...new Set(poses)].join(',') + ')');
    check(new Set(puffs).size === 1, 'flutter landing with Jump held: the same draw calls every frame (no puff flicker)');
  }
  // art vs pixel-grid fallback never alternates: every frame of the playthrough above used art
  check(stand.concat(walk, stop, air).every(x => x !== null), 'Marmar painted art drawn on every frame');
}

section('jump presses are never swallowed');
{
  const t = gotoWorld(0);
  const g = t.game, p = g.player;
  quietLevel(g);
  const c0 = flatRun(g, 4);
  let held1 = 0, tapped = 0;
  for (let phase = 0; phase < 12; phase++) {
    // a 1-frame press, at every phase of the standing settle/snap cycle
    p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0; p.invuln = 999;
    t.frame(20 + phase);
    t.hold('Space', true); t.frame(); t.hold('Space', false);
    if (p.vy < -10) held1++;
    t.frame(80);
    // a tap entirely between two frames (keydown + keyup before the next frame)
    p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0;
    t.frame(20 + phase);
    t.key('Space'); t.frame();
    if (p.vy < -10) tapped++;
    t.frame(80);
  }
  check(held1 === 12, '1-frame Jump presses: ' + held1 + '/12 jumped');
  check(tapped === 12, 'quick taps between frames: ' + tapped + '/12 jumped');
  // touch Jump button tap too
  p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0; t.frame(21);
  t.pressJumpButton(); t.frame();
  check(p.vy < -10, 'a quick tap on the on-screen Jump button jumps');
  t.frame(80);
  // no double jump: pressing again right after take-off (inside the grace window) does nothing
  p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0; t.frame(20);
  t.hold('Space', true); t.frame(); t.hold('Space', false);
  const vys = [p.vy];
  for (let i = 0; i < 4; i++) { t.key('Space'); t.frame(); vys.push(p.vy); }
  check(vys.every((v, i) => i === 0 || Math.abs(v - (vys[i - 1] + 0.7)) < 1e-9), 'no second jump in the air (vy ' + vys.map(v => v.toFixed(1)).join(' ') + ')');
  t.frame(80);
  check(p.onGround || p.airFrames <= g.GROUND_GRACE, 'landed again');
  // holding Jump down: jumps once per landing (world 1 bunny hop), never twice per hop
  let takeoffs = 0, prev = 0;
  t.hold('Space', true);
  for (let i = 0; i < 200; i++) { t.frame(); if (p.vy < -12 && prev >= 0) takeoffs++; prev = p.vy; }
  t.hold('Space', false);
  check(takeoffs >= 4 && takeoffs <= 6, 'holding Jump: one take-off per hop (' + takeoffs + ' in 200 frames)');
  // a tiny bit of coyote time: Jump just after walking off a ledge still works
  const L = g.level; let gap = -1;
  for (let c = 4; c < L.cols - 3; c++) if (L.solid[10][c - 1] && !L.solid[10][c] && !L.solid[10][c + 1]) { gap = c; break; }
  p.x = gap * TILE_PX - p.w - 20; p.y = 10 * TILE_PX - p.h; p.vy = 0; t.frame(10);
  t.hold('ArrowRight', true);
  let k = 0; while (p.x < gap * TILE_PX && k++ < 30) t.frame();
  t.frame(1);
  t.hold('Space', true); t.frame(); t.hold('Space', false); t.hold('ArrowRight', false);
  check(p.vy < -10, 'Jump 2 frames after stepping off a ledge still jumps (coyote time)');
}

section('fixed 60 Hz timestep at any refresh rate');
{
  const run = (hz, seconds, extra) => {
    const t = gotoWorld(0);
    const g = t.game, p = g.player;
    quietLevel(g);
    const c0 = flatRun(g, 18);
    p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0; p.invuln = 0;
    t.frame(20);
    const x0 = p.x, s0 = g.stepCount;
    t.hold('ArrowRight', true);
    let draws = 0;
    const n = Math.round(hz * seconds);
    for (let i = 0; i < n; i++) {
      t.calls.length = 0; t.frame(1, 1000 / hz);
      if (t.texts().some(x => /^النقاط /.test(x))) draws++;
    }
    t.hold('ArrowRight', false);
    return { dx: p.x - x0, steps: g.stepCount - s0, draws, t, g, p };
  };
  const r60 = run(60, 1), r120 = run(120, 1), r144 = run(144, 1), r30 = run(30, 1);
  check(r60.steps === 60 && Math.abs(r60.dx - 4.5 * 60) < 1e-6, '60 Hz: 60 steps, ' + r60.dx + 'px in 1s');
  for (const [name, r] of [['120 Hz', r120], ['144 Hz', r144], ['30 Hz', r30]]) {
    check(Math.abs(r.steps - 60) <= 1, name + ': ' + r.steps + ' game steps per second');
    check(Math.abs(r.dx - r60.dx) <= 4.5 + 1e-6, name + ': moves ' + r.dx + 'px per second (60 Hz: ' + r60.dx + ')');
  }
  check(r120.draws >= 59 && r120.draws <= 61, '120 Hz: draws only when the game stepped (' + r120.draws + ' draws for 120 frames)');
  check(r144.draws >= 59 && r144.draws <= 61, '144 Hz: ' + r144.draws + ' draws for 144 frames');
  check(r30.draws === 30, '30 Hz: every frame draws, with 2 steps each');
  // a jump at 120 Hz follows exactly the same arc as at 60 Hz
  const arc = (hz) => {
    const t = gotoWorld(0), g = t.game, p = g.player;
    quietLevel(g);
    const c0 = flatRun(g, 6);
    p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0; p.invuln = 0;
    t.frame(21);
    t.hold('Space', true);
    const ys = [];
    const per = hz / 60;
    for (let i = 0; i < 40 * per; i++) { t.frame(1, 1000 / hz); if ((i + 1) % per === 0) ys.push(+p.y.toFixed(6)); }
    t.hold('Space', false);
    return ys;
  };
  check(JSON.stringify(arc(60)) === JSON.stringify(arc(120)), 'a jump at 120 Hz traces the same arc as at 60 Hz');
  // a hidden tab coming back (a 5 s gap): one step, no burst of catch-up
  {
    const g = r60.g, s0 = g.stepCount, x0 = r60.p.x;
    r60.t.frame(1, 5000);
    check(g.stepCount - s0 === 1, 'after a 5 s gap: just one step (' + (g.stepCount - s0) + ')');
    // a long hitch (200 ms): catches up at most 5 steps
    const s1 = g.stepCount; r60.t.frame(1, 200);
    check(g.stepCount - s1 === 5, 'a 200 ms hitch catches up at most 5 steps (' + (g.stepCount - s1) + ')');
    r60.t.win.dispatch('blur', {}); const s2 = g.stepCount; r60.t.frame(1, 100);
    check(g.stepCount - s2 === 1, 'after the window was blurred: the clock restarts (one step)');
  }
  // typing in scenes: same speed at 120 Hz
  {
    const t = boot(); t.frame(); t.key('Enter');
    t.frame(1);
    const sh0 = t.game.scene.shown;
    t.frame(60, 1000 / 120);
    const typed120 = t.game.scene.shown - sh0;
    const u = boot(); u.frame(); u.key('Enter');
    u.frame(1);
    const sh1 = u.game.scene.shown;
    u.frame(30);
    const typed60 = u.game.scene.shown - sh1;
    check(Math.abs(typed120 - typed60) < 1e-9 && typed60 > 0, 'scene text types at the same speed at 120 Hz (' + typed120 + ' vs ' + typed60 + ' chars in 0.5s)');
  }
}

section('hurt blink: still there, but gentle');
{
  const t = gotoWorld(0);
  const g = t.game, p = g.player;
  quietLevel(g);
  const c0 = flatRun(g, 4);
  p.x = c0 * TILE_PX + 4; p.y = 10 * TILE_PX - p.h; p.vy = 0; t.frame(10);
  p.invuln = 60;
  const alphas = [];
  for (let i = 0; i < 48; i++) { t.calls.length = 0; t.frame(); const d = marmarDrawn(t); alphas.push(d.count ? d.alpha : 0); }
  check(alphas.every(a => a > 0), 'Marmar is never fully invisible while blinking');
  check(alphas.some(a => Math.abs(a - g.BLINK_ALPHA) < 1e-9) && alphas.some(a => a === 1), 'blinks between full and faint (alpha ' + g.BLINK_ALPHA + ')');
  // runs of equal alpha are BLINK_FRAMES (6) long, not 4
  const runs = []; let run = 1;
  for (let i = 1; i < alphas.length; i++) { if (alphas[i] === alphas[i - 1]) run++; else { runs.push(run); run = 1; } }
  check(g.BLINK_FRAMES === 6 && runs.slice(1).every(r => r === 6), 'blink toggles every 6 frames (runs ' + runs.join(',') + ')');
  t.frame(30);
  t.calls.length = 0; t.frame();
  check(p.invuln === 0 && marmarDrawn(t).alpha === 1, 'back to solid when the invulnerability ends');
}

section('backing store: no reallocation churn');
{
  for (const [cssW, dpr] of [[400, 2], [399, 2], [401, 2], [640, 1.25], [639, 1.25], [800, 1], [801, 1], [533, 1.5], [534, 1.5], [472, 3], [880, 2], [1000, 0.9]]) {
    const t = boot({ cssW, dpr });
    let sets = 0, w = t.canvas.width;
    Object.defineProperty(t.canvas, 'width', { get: () => w, set: (v) => { sets++; w = v; }, configurable: true });
    t.frame(120);
    t.key('Enter'); t.frame(120);
    check(sets <= 1, `css ${cssW}px @${dpr}x: backing store set ${sets} time(s) in 240 frames (width ${w})`);
  }
}

section('home-screen app: manifest, icons, meta tags');
{
  const isRelative = (u) => !!u && !/^(\/|[a-z]+:)/i.test(u);
  const mfPath = join(root, 'manifest.webmanifest');
  check(existsSync(mfPath), 'manifest.webmanifest exists');
  const mf = existsSync(mfPath) ? JSON.parse(readFileSync(mfPath, 'utf8')) : {};
  check(mf.short_name === 'مرمر' && /مرمر/.test(mf.name || ''), 'manifest names the game (short_name مرمر)');
  check(mf.lang === 'ar' && mf.dir === 'rtl', 'manifest is Arabic, right-to-left');
  check(mf.display === 'fullscreen' || mf.display === 'standalone', 'manifest display is fullscreen/standalone');
  check(mf.orientation === 'landscape', 'manifest asks for landscape');
  check(typeof mf.id === 'string' && isRelative(mf.id), 'manifest has a relative id');
  check(isRelative(mf.start_url) && isRelative(mf.scope), 'manifest start_url/scope are relative (works under /super-marmar/)');
  check(!!mf.background_color && !!mf.theme_color, 'manifest has background + theme colours');
  const icons = mf.icons || [];
  for (const want of [192, 512]) {
    const ic = icons.find(i => i.sizes === want + 'x' + want && /any/.test(i.purpose || 'any'));
    check(!!ic, 'manifest lists a ' + want + 'px icon');
    if (!ic) continue;
    check(isRelative(ic.src), want + 'px icon path is relative: ' + ic.src);
    const f = join(root, ic.src);
    const sz = existsSync(f) ? pngSize(f) : null;
    check(!!sz && sz.w === want && sz.h === want, want + 'px icon file exists and is ' + want + 'x' + want);
  }
  const mask = icons.filter(i => i.purpose === 'maskable');
  check(mask.length >= 1, 'manifest has a maskable icon');
  for (const ic of mask) { const f = join(root, ic.src); const sz = existsSync(f) ? pngSize(f) : null; check(isRelative(ic.src) && !!sz && ic.sizes === sz.w + 'x' + sz.h, 'maskable icon ' + ic.src + ' exists at ' + ic.sizes); }
  const links = [...html.matchAll(/<link\b[^>]*>/g)].map(m => m[0]);
  const href = (rel) => { const l = links.find(x => new RegExp('rel="' + rel + '"').test(x)); const m = l && /href="([^"]+)"/.exec(l); return m ? m[1] : null; };
  for (const rel of ['manifest', 'apple-touch-icon', 'icon']) {
    const h = href(rel);
    check(isRelative(h), '<link rel="' + rel + '"> has a relative href (' + h + ')');
    check(!!h && existsSync(join(root, h)), '<link rel="' + rel + '"> file exists');
  }
  for (const name of ['apple-mobile-web-app-capable', 'mobile-web-app-capable', 'apple-mobile-web-app-status-bar-style', 'theme-color']) {
    check(new RegExp('<meta name="' + name + '" content="[^"]+"').test(html), '<meta name="' + name + '"> present');
  }
  check(/name="apple-mobile-web-app-status-bar-style" content="black-translucent"/.test(html), 'status bar style is black-translucent');
}

section('CSS: every dvh declaration has a non-dvh fallback just before it');
{
  const css = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map(m => m[1]).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  let n = 0;
  for (const block of css.split(/[{}]/)) {
    const decls = block.split(';').map(d => d.trim()).filter(d => /^[-a-z]+\s*:/.test(d));
    decls.forEach((d, i) => {
      if (!/dvh/.test(d)) return;
      n++;
      const prop = d.split(':')[0].trim();
      const prev = decls[i - 1];
      check(!!prev && prev.split(':')[0].trim() === prop && !/dvh/.test(prev), 'dvh fallback missing before "' + d + '"');
    });
  }
  check(n >= 4, 'found the dvh declarations (' + n + ')');
  console.log('  ' + n + ' dvh declarations, each after a fallback');
}

section('touch layout: canvas maximised, controls clear of HUD/Skip');
{
  const t = boot();
  const layout = t.game.computeLayout, B = t.game.FRAME_B;
  const VIEWS = [
    [844, 390], [932, 430], [1000, 460], [740, 360], [390, 844], [360, 740], [1024, 768], [1180, 820], [768, 1024],
    [844, 390, { top: 0, right: 47, bottom: 21, left: 47 }], [390, 844, { top: 47, right: 0, bottom: 34, left: 0 }],
    [667, 375], [896, 414, { top: 0, right: 44, bottom: 21, left: 44 }], [1366, 1024], [320, 568],
  ];
  for (const [vw, vh, ins0] of VIEWS) {
    for (const fs of [true, false]) {
      const ins = ins0 || { top: 0, right: 0, bottom: 0, left: 0 };
      const L = layout(vw, vh, ins, fs), c = L.canvas, tag = vw + 'x' + vh + (ins0 ? ' (insets)' : '') + (fs ? ' +fs' : '') + ' ' + L.mode;
      const iw = c.w - 2 * B, ih = c.h - 2 * B;
      check(Math.abs(iw * 3 / 5 - ih) <= 1, tag + ': canvas inside the frame is 5:3 (' + iw + 'x' + ih + ')');
      check(c.x >= ins.left - 0.5 && c.y >= ins.top - 0.5 && c.x + c.w <= vw - ins.right + 0.5 && c.y + c.h <= vh - ins.bottom + 0.5,
        tag + ': canvas inside the safe area ' + JSON.stringify(c));
      const fullW = Math.min(vw - ins.left - ins.right, (vh - ins.top - ins.bottom - 2 * B) * 5 / 3 + 2 * B);
      // 85% of the largest canvas (KEEP_AREA), with 1% slack for whole-pixel rounding
      check(c.w * c.h >= 0.85 * 0.99 * fullW * fullW * 0.6, tag + ': canvas keeps >= 85% of the largest possible area');
      check(L.s >= 56 && L.j >= 76, tag + ': buttons >= 56px, Jump >= 76px (' + L.s + '/' + L.j + ')');
      // boxes of both clusters, in viewport coordinates
      const mv = { x: L.move.x, y: vh - L.move.bottom - L.move.h, w: L.move.w, h: L.move.h };
      const ac = { x: vw - L.action.right - L.action.w, y: vh - L.action.bottom - L.action.h, w: L.action.w, h: L.action.h };
      for (const [name, b] of [['arrows', mv], ['jump/M', ac]]) {
        check(b.x >= 0 && b.y >= 0 && b.x + b.w <= vw && b.y + b.h <= vh - ins.bottom, tag + ': ' + name + ' on screen, above the home bar');
        const hit = b.x < c.x + c.w && b.x + b.w > c.x && b.y < c.y + c.h && b.y + b.h > c.y;
        // the HUD and Skip live in the top 64/480 of the canvas: never covered
        check(!hit || b.y >= c.y + c.h * 64 / 480, tag + ': ' + name + ' clear of the HUD/Skip strip');
        const flag = name === 'arrows' ? L.move.overlap : L.action.overlap;
        check(hit === !!flag, tag + ': ' + name + ' overlap flag matches (' + hit + ')');
      }
      check(mv.x + mv.w <= ac.x, tag + ': arrows and Jump do not collide');
      if (vh > vw) {
        check(L.mode === 'below' && c.w >= vw - ins.left - ins.right - 1 && c.y === ins.top, tag + ': portrait canvas full width at the top');
      }
    }
  }
  // the reported phone: full height, no overlay
  const P = layout(1000, 460, null, true);
  check(P.mode === 'side' && P.canvas.h === 460 && !P.move.overlap && !P.action.overlap, '1000x460: full-height canvas, controls in the gutters');
  check(P.canvas.w * P.canvas.h / (1000 * 460) > 0.7, '1000x460: canvas covers > 70% of the screen (was ~40%)');
  const Q = layout(740, 360, null, true);
  check(Q.mode === 'overlay' && Q.canvas.h === 360 && Q.move.overlap, '740x360: full height, arrows overlaid (gutters too narrow)');
}

section('fullscreen button + rotate hint');
{
  const mkStyle = () => ({ setProperty(k, v) { this[k] = v; } });
  const mkEl = () => { const cls = new Set(); return Object.assign(makeTarget(), { style: mkStyle(), removeAttribute(a) { if (a === 'style') this.style = mkStyle(); }, classList: { toggle(c, on) { if (on) cls.add(c); else cls.delete(c); }, add(c) { cls.add(c); }, remove(c) { cls.delete(c); }, contains: (c) => cls.has(c) }, cls }); };
  const run = ({ api, vw = 1000, vh = 460, coarse = true, stored = null, throws = false, displayFs = false }) => {
    const root = mkEl(), els = { wrap: mkEl(), moveCluster: mkEl(), actionCluster: mkEl(), fsBtn: mkEl(), rotateHint: mkEl() };
    const media = { coarse, displayFs }, mqListeners = [];
    let fsActive = false;
    if (api) root.requestFullscreen = () => { fsActive = true; return Promise.resolve(); };
    const store = { getItem: (k) => { if (throws) throw new Error('blocked'); return k === 'marmar.rotateHintDismissed' ? stored : null; }, setItem: (k, v) => { if (throws) throw new Error('blocked'); stored = v; } };
    const t = boot({
      doc: (d) => { const orig = d.getElementById; return { documentElement: root, fullscreenEnabled: api ? true : undefined, get fullscreenElement() { return fsActive ? root : null; }, getElementById: (id) => els[id] || orig(id) }; },
      winExtra: { innerWidth: vw, innerHeight: vh,
        matchMedia: (q) => ({ matches: /display-mode/.test(q) ? media.displayFs : media.coarse && /coarse|max-width/.test(q),
          addListener: (fn) => mqListeners.push(fn) }),   // old-Safari API only: exercises the fallback
        get localStorage() { if (throws) throw new Error('no storage'); return store; } },
    });
    return { t, root, els, media, mqListeners, stored: () => stored, setFs: (v) => { fsActive = v; } };
  };
  const a = run({ api: false });
  check(a.t.game.fullscreenApi() === null, 'no Fullscreen API (iPhone Safari): fullscreenApi() is null');
  check(!a.root.cls.has('fs-ok'), 'no Fullscreen API: the button stays hidden (no fs-ok class)');
  check(a.root.cls.has('mlayout'), 'touch device gets the touch layout');
  const b = run({ api: true });
  check(!!b.t.game.fullscreenApi(), 'Fullscreen API present: fullscreenApi() works');
  check(b.root.cls.has('fs-ok'), 'Fullscreen API present: button shown (fs-ok)');
  const d = run({ api: true, coarse: false });
  check(!d.root.cls.has('mlayout'), 'desktop (fine pointer, wide): keeps the stylesheet layout');
  // rotate hint: portrait touch only, remembers dismissal, survives blocked storage
  const p = run({ api: false, vw: 390, vh: 844 });
  check(p.root.cls.has('show-rotate'), 'portrait phone shows the turn-sideways hint');
  p.els.rotateHint.dispatch('click', { preventDefault() {} });
  check(!p.root.cls.has('show-rotate') && p.stored() === '1', 'tapping the hint hides it and remembers that');
  check(!run({ api: false, vw: 390, vh: 844, stored: '1' }).root.cls.has('show-rotate'), 'a dismissed hint stays hidden');
  check(!run({ api: false }).root.cls.has('show-rotate'), 'no hint in landscape');
  const q = run({ api: false, vw: 390, vh: 844, throws: true });
  check(q.root.cls.has('show-rotate'), 'blocked localStorage: hint still works');
  q.els.rotateHint.dispatch('click', { preventDefault() {} });
  check(!q.root.cls.has('show-rotate'), 'blocked localStorage: dismissing does not throw');
  // launched full screen from the home screen: no button; but in API full screen
  // (display-mode can match then too) the button stays as the way out
  const e = run({ api: true, displayFs: true });
  check(!e.root.cls.has('fs-ok'), 'home-screen full screen (display-mode): no full-screen button');
  e.setFs(true); e.t.game.layoutScreen();
  check(e.root.cls.has('fs-ok'), 'API full screen active: the button stays visible to exit');
  check(!run({ api: false, vw: 768, vh: 1024 }).root.cls.has('show-rotate'), 'no turn-sideways hint on a tablet in portrait');
  const lay = b.t.game.lastLayout;
  check(!!lay && b.els.wrap.style.height === '460px' && b.t.canvas.style.width === lay.canvas.w + 'px', 'layoutScreen sizes the wrap and canvas');
}

section('relayout: resize, rotation, pointer change, touch to desktop');
{
  const mkStyle = () => ({ setProperty(k, v) { this[k] = v; } });
  const mkEl = () => { const cls = new Set(); return Object.assign(makeTarget(), { style: mkStyle(), removeAttribute(a) { if (a === 'style') this.style = mkStyle(); }, classList: { toggle(c, on) { if (on) cls.add(c); else cls.delete(c); }, add(c) { cls.add(c); }, remove(c) { cls.delete(c); }, contains: (c) => cls.has(c) }, cls }); };
  const root = mkEl(), els = { wrap: mkEl(), moveCluster: mkEl(), actionCluster: mkEl(), fsBtn: mkEl(), rotateHint: mkEl() };
  const media = { coarse: true }, mq = [];
  const winExtra = { innerWidth: 1000, innerHeight: 460,
    matchMedia: (q) => ({ matches: !/display-mode/.test(q) && media.coarse && /coarse|max-width/.test(q), addEventListener: (type, fn) => mq.push(fn) }) };
  const t = boot({ doc: (d) => { const orig = d.getElementById; return { documentElement: root, getElementById: (id) => els[id] || orig(id) }; }, winExtra });
  const w0 = t.canvas.style.width;
  check(root.cls.has('mlayout') && w0 === '762px', 'first layout at 1000x460 (canvas ' + w0 + ')');
  t.win.innerWidth = 460; t.win.innerHeight = 1000; t.win.dispatch('resize', {}); t.frame();
  check(t.canvas.style.width === '460px' && t.game.lastLayout.mode === 'below', 'resize to portrait re-lays out (canvas ' + t.canvas.style.width + ')');
  t.win.innerWidth = 844; t.win.innerHeight = 390; t.win.dispatch('orientationchange', {}); t.frame();
  check(t.game.lastLayout.vw === 844 && t.game.lastLayout.mode === 'side', 'orientationchange re-lays out');
  check(els.actionCluster.style['--play-b'] !== undefined && els.actionCluster.style['--story-b'] !== undefined, 'action cluster gets play + story positions');
  check(mq.length === 1, 'listens for (pointer: coarse) changes');
  media.coarse = false; mq.forEach(fn => fn({})); t.frame();
  check(!root.cls.has('mlayout') && t.game.lastLayout === null, 'pointer turns fine: back to the desktop layout');
  check(!t.canvas.style.width && !t.canvas.style.left && !els.wrap.style.height && els.actionCluster.style['--play-b'] === undefined,
    'desktop layout: inline sizes/positions cleared');
  t.frame();
  // game state drives html.ui-story (scenes/results hide the overlaid arrows)
  check(root.cls.has('ui-story'), 'start screen: ui-story on');
  t.key('Enter'); t.key('Escape'); t.frame();
  check(t.game.state === 'playing' && !root.cls.has('ui-story'), 'playing: ui-story off');
  t.teleportToGoal(); t.frame();
  check(t.game.state === 'scene' && root.cls.has('ui-story'), 'end scene: ui-story on again');
}

section('scenes: overlaid controls never cover the text boxes');
{
  const t = boot();
  const layout = t.game.computeLayout, B = t.game.FRAME_B, SL = t.game.SCENE_LAYOUT;
  const boxes = ['talk', 'note', 'book'].map(k => SL[k].box);
  check(boxes.every(b => b.y >= 296), 'scene text boxes are in the bottom band (y >= 296)');
  const VIEWS = [[667, 375], [640, 360], [568, 320], [740, 360], [812, 330], [844, 340], [568, 270], [736, 414], [844, 390, { top: 0, right: 47, bottom: 21, left: 47 }]];
  let overlays = 0;
  for (const [vw, vh, ins] of VIEWS) {
    for (const fs of [true, false]) {
      const L = layout(vw, vh, ins, fs), c = L.canvas, sc = (c.h - 2 * B) / 480;
      const tag = vw + 'x' + vh + (fs ? ' +fs' : '') + ' ' + L.mode;
      if (L.mode === 'overlay') overlays++;
      const toCanvas = (x, y, w, h) => ({ x: (x - c.x - B) / sc, y: (y - c.y - B) / sc, w: w / sc, h: h / sc });
      const rects = [];
      if (!L.story.hideMove) rects.push(['arrows', toCanvas(L.move.x, vh - L.move.bottom - L.move.h, L.move.w, L.move.h)]);
      const showFs = fs && !L.story.hideFs;
      const f = showFs ? L.f + L.gap : 0;
      const aw = L.story.row ? f + L.s + L.gap + L.j : (L.action.stack ? Math.max(L.j, L.s, showFs ? L.f : 0) : f + L.s + L.gap + L.j);
      const ah = L.story.row || !L.action.stack ? L.j : f + L.s + L.gap + L.j;
      if (!L.story.faint) rects.push(['jump/M', toCanvas(vw - L.action.right - aw, vh - L.story.bottom - ah, aw, ah)]);
      check(!L.story.faint, tag + ': Jump column fits above the text band (not left faint)');
      for (const [name, r] of rects) {
        for (const b of boxes) {
          const hit = r.x < b.x + b.w && r.x + r.w > b.x && r.y < b.y + b.h && r.y + r.h > b.y;
          if (hit) { check(false, tag + ': ' + name + ' covers a scene text box ' + JSON.stringify(r)); break; }
        }
        check(r.y >= 64 || r.x + r.w <= 0 || r.x >= 800, tag + ': ' + name + ' clear of HUD/Skip in scenes');
      }
    }
  }
  check(overlays >= 6, 'these viewports really exercise the overlay layout (' + overlays + ')');
}

section('tap mapping with the thin touch-layout frame');
{
  for (const [cssW, border] of [[614, 3], [762, 3], [360, 3], [400, 4], [880, 8]]) {
    const t = boot({ cssW, border });
    t.frame(); t.key('Enter'); t.key('Escape'); t.frame();
    t.teleportToGoal(); t.frame();
    const sb = t.game.SKIP_BOX;
    t.tapCanvas(sb.x - 8 - 2.5, sb.y + sb.h / 2); t.frame();   // Skip has an 8px forgiving pad
    check(t.label() === 'scene:w1_end', `${cssW}px/${border}px border: a tap just outside Skip (and its pad) does not skip (got ${t.label()})`);
    t.tapCanvas(sb.x - 8 + 2.5, sb.y + sb.h + 8 - 2.5); t.frame();
    check(t.label() === 'levelcomplete:0', `${cssW}px/${border}px border: a tap just inside the pad's corner skips (got ${t.label()})`);
  }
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
