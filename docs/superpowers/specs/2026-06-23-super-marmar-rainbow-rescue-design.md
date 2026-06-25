# Super Marmar: Rainbow Rescue — Design

**Date:** 2026-06-23
**For:** Marmar (age 8)

## Concept
A gentle pixel-art platformer. Play as **Marmar** (a Cinnamoroll-style white long-eared pup), hop across 5 pastel worlds, collect hearts and stars, bounce on **Kuromi** enemies, and reach **Hello Kitty** at the end of each level — finishing with a Rainbow Castle rescue.

## Tech approach
- **Single self-contained `index.html`** — HTML5 Canvas + vanilla JavaScript. No libraries, no build step, no internet. Double-click to play in any browser.
- **Art:** hand-authored pixel sprites defined as pixel grids in code (palette + 2D char maps), drawn scaled up. Zero external image files. Reference art (`ref-art/`) is style guide only; the game does not depend on it.
- **Music:** generated live via Web Audio API (looping cheerful chiptune) plus sound effects (jump, heart, star, win, hit). No audio files.

## Controls
- Move: ← / → arrows
- Jump: Spacebar **or** ↑ arrow
- Mute music: M

## Gameplay (very gentle mode)
- 3 hearts per level shown in HUD.
- Touching Kuromi or falling in a gap = lose 1 heart and respawn at a nearby checkpoint (never a full restart).
- Jumping **on top** of Kuromi defeats it (cute poof) and bounces Marmar up.
- Losing all hearts = soft reset to 3 hearts at last checkpoint (no harsh game-over).
- Collectibles: **hearts** (points along the path) and hidden **stars** (bonus in tricky spots).
- Goal: reach Hello Kitty → "Level Complete!" → next level.

## The 5 worlds (~2–3 min each, gradually harder)
1. 🌸 Pastel Meadow — gentle intro
2. 🍬 Candy Land — bouncy candy platforms
3. ☁️ Cloud Sky — floating platforms, small gaps
4. 🌙 Starry Night — moving platforms
5. 🌈 Rainbow Castle — rescue Hello Kitty, victory celebration

## Physics tuning
- TILE = 40px, view 800×480 (20×12 tiles), horizontal scrolling.
- Move speed ~4.5, gravity ~0.7, jump velocity ~-13.5 → jump height ~3 tiles, jump distance ~4 tiles. Gaps kept to 3–4 tiles so they are always clearable.

## Code structure (one file, organized sections)
- Palette + sprite pixel-grids (Marmar, Kuromi, Hello Kitty, heart, star)
- Level definitions (width, gaps, platforms, hearts, stars, enemies, movers, start, goal)
- Level builder (def → solid tile grid + entities)
- Engine (input, player physics, tile + moving-platform collision, enemy patrol, camera)
- Audio (chiptune loop + SFX)
- Render (pixel sprites, themed backgrounds, HUD)
- Game flow (start → playing → level complete → win)

## Out of scope (kept simple on purpose)
No accounts, save files, settings menus, timers, or extra power-ups.
