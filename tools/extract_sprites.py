#!/usr/bin/env python3
"""Extract individual transparent sprites from the character sheets in new-artwork/.

Usage (from the repo root, with Pillow + numpy + scipy installed):
    python tools/extract_sprites.py [--contact PATH]

Reads  new-artwork/Gemini_Generated_Image_v19bmmv19bmmv19b*.jpeg
Writes assets/sprites/<name>.png and assets/sprites/manifest.json

Each sprite is defined by a generous crop box (full-resolution sheet coords)
around one pose. Inside that box:
  1. the background colour is estimated from the box border;
  2. background = pixels near that colour (or a darker shade of it, i.e. the
     soft drop shadows) that are connected to the box border (flood fill), plus
     large enclosed pockets of pure background colour (gaps between arms/legs);
  3. the largest foreground blob is kept, plus any other blob within `near`
     px of it (whiskers, ears, flames...), so sparkles/hearts/labels drop out;
  4. the result is trimmed, scaled to HEIGHT (192) px tall (2x the
     largest on-screen size, so they stay crisp on high-DPI screens) and given a hard 0/255 alpha.
"""
import argparse
import json
import os
import sys

import numpy as np
from PIL import Image
from scipy import ndimage as ndi

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "new-artwork")
OUT = os.path.join(ROOT, "assets", "sprites")
HEIGHT = 192


def sheet(n):
    suffix = "" if n == 0 else " (%d)" % n
    return os.path.join(SRC, "Gemini_Generated_Image_v19bmmv19bmmv19b%s.jpeg" % suffix)


# name: (sheet number, (x0, y0, x1, y1), facing, options)
# options: near   - max gap (px) for extra blobs to be kept with the main one
#          tol    - colour distance treated as background
#          holes  - remove enclosed pockets of background colour (default True)
#          shadow - also treat darker shades of the bg colour as background
#          flip   - mirror horizontally (source faces left)
#          minarea- extra blobs smaller than this are dropped
SPRITES = {
    # Cinnamoroll -> Marmar (player)
    "marmar_idle": (8, (40, 350, 650, 745), "front", {}),
    "marmar_side": (8, (710, 350, 1080, 745), "right", {}),
    "marmar_happy": (8, (890, 872, 1540, 1235), "front", {}),
    "marmar_sit": (8, (1760, 860, 2340, 1225), "front", {}),
    "marmar_float": (8, (850, 1350, 1580, 1780), "front", {}),
    "marmar_jump": (8, (1720, 1250, 2350, 1775), "front", {}),
    # Hello Kitty
    "hellokitty_idle": (0, (110, 355, 600, 960), "front", {}),
    "hellokitty_wave": (0, (130, 1130, 600, 1740), "front", {}),
    "hellokitty_jump": (0, (960, 1040, 1440, 1740), "front", {}),
    "hellokitty_sit": (0, (1800, 1210, 2280, 1740), "front", {}),
    # Kuromi
    "kuromi_idle": (7, (550, 260, 930, 715), "front", {}),
    "kuromi_side": (7, (1060, 250, 1360, 715), "right", {}),
    "kuromi_angry": (7, (1910, 1280, 2280, 1750), "front", {"near": 60}),
    "kuromi_happy": (7, (1310, 1240, 1680, 1760), "front", {}),
    "kuromi_sit": (7, (1920, 790, 2290, 1225), "front", {}),
    # My Melody
    "mymelody_idle": (5, (140, 350, 500, 1000), "front", {}),
    "mymelody_wave": (5, (660, 1120, 1100, 1690), "front", {}),
    "mymelody_cheer": (5, (1270, 1080, 1760, 1690), "front", {}),
    "mymelody_sit": (5, (150, 1100, 500, 1690), "front", {}),
    # Pompompurin
    "pompompurin_idle": (10, (80, 390, 580, 940), "front", {}),
    "pompompurin_cheer": (10, (1190, 1070, 1790, 1680), "front", {"near": 6}),
    "pompompurin_eat": (10, (1860, 1220, 2300, 1730), "front", {}),
    # Aggretsuko
    "retsuko_idle": (6, (70, 280, 490, 880), "front", {}),
    "retsuko_happy": (6, (680, 1160, 1100, 1750), "front", {}),
    "retsuko_roar": (6, (1210, 1040, 1830, 1760), "front", {"near": 80}),
    "retsuko_sing": (6, (1850, 1140, 2320, 1750), "front", {}),
    # Little Twin Stars
    "kiki_idle": (2, (60, 300, 470, 785), "front", {}),
    "kiki_float": (2, (1560, 290, 1920, 755), "front", {}),
    "kiki_star": (2, (1960, 300, 2310, 785), "front", {}),
    "lala_idle": (2, (50, 1050, 470, 1565), "front", {}),
    "lala_float": (2, (1570, 1040, 1930, 1525), "front", {}),
    "lala_wand": (2, (1970, 1040, 2360, 1565), "front", {}),
    # Gudetama
    "gudetama_shell": (9, (320, 350, 710, 720), "front", {}),
    "gudetama_lounge": (9, (140, 870, 860, 1190), "front", {}),
    "gudetama_bacon": (9, (930, 870, 1620, 1210), "front", {}),
    "gudetama_sigh": (9, (1800, 840, 2230, 1200), "front", {"near": 60}),
    # Chococat
    "chococat_idle": (4, (120, 520, 510, 925), "front", {}),
    "chococat_curious": (4, (550, 1280, 930, 1650), "front", {}),
    "chococat_wave": (4, (1500, 1290, 1812, 1650), "front", {}),
    # Tuxedosam
    "tuxedosam_idle": (1, (130, 360, 490, 760), "front", {}),
    "tuxedosam_cheer": (1, (700, 1270, 1120, 1710), "front", {}),
    # Badtz-Maru
    "badtzmaru_idle": (11, (100, 300, 490, 870), "front", {}),
    "badtzmaru_arms": (11, (590, 1090, 940, 1670), "front", {}),
    "badtzmaru_joy": (11, (1900, 1000, 2330, 1600), "front", {}),
    # Pochacco
    "pochacco_idle": (13, (140, 280, 580, 890), "front", {}),
    "pochacco_run": (13, (980, 1020, 1470, 1680), "right", {}),
    "pochacco_jump": (13, (1730, 980, 2260, 1670), "front", {}),
    # Keroppi
    "keroppi_idle": (12, (110, 340, 540, 872), "front", {}),
    "keroppi_happy": (12, (1240, 1090, 1780, 1680), "front", {}),
    "keroppi_jump": (12, (80, 1000, 580, 1590), "front", {}),
    # Hangyodon
    "hangyodon_idle": (3, (110, 340, 580, 955), "front", {}),
    "hangyodon_happy": (3, (970, 1070, 1430, 1695), "front", {}),
    "hangyodon_surprised": (3, (180, 1070, 660, 1695), "front", {}),
}

DEFAULTS = {"near": 30, "tol": 48, "holes": True, "shadow": True, "flip": False,
            "minarea": 60, "hole_tol": 34, "hole_min": 350}


# per-sheet overrides (applied before per-sprite options)
SHEET_OPTS = {
    2: {"tol": 30, "hole_tol": 24, "near": 6},          # Kiki's pale blue hair is close to the lilac bg
    3: {"tol": 24, "holes": False},          # Hangyodon's pale belly is close to the teal bg
    10: {"holes": False},                    # Pompompurin's body is the exact bg yellow
}


def bg_mask(rgb, opt):
    """Boolean mask of background pixels for a crop (H, W, 3) int array."""
    h, w, _ = rgb.shape
    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
    bg = np.median(border, axis=0)
    dist = np.sqrt(((rgb - bg) ** 2).sum(-1))
    cand = dist < opt["tol"]
    if opt["shadow"]:
        ratio = rgb / np.maximum(bg, 1)
        rmin, rmax = ratio.min(-1), ratio.max(-1)
        cand |= (rmin > 0.48) & (rmax < 1.0) & (rmax - rmin < 0.24)
    lab, _ = ndi.label(cand)
    edge = np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))
    edge = edge[edge > 0]
    mask = np.isin(lab, edge)
    if opt["holes"]:
        pocket = (dist < opt["hole_tol"]) & ~mask
        plab, n = ndi.label(pocket)
        if n:
            sizes = ndi.sum(pocket, plab, range(1, n + 1))
            big = np.nonzero(sizes >= opt["hole_min"])[0] + 1
            mask |= np.isin(plab, big)
    return mask


def keep_main(fg, opt):
    """Keep the largest blob plus blobs within opt['near'] px of what is kept."""
    lab, n = ndi.label(fg, structure=np.ones((3, 3)))
    if n == 0:
        return fg
    sizes = ndi.sum(fg, lab, range(1, n + 1))
    keep = lab == (np.argmax(sizes) + 1)
    kept = {np.argmax(sizes) + 1}
    changed = True
    while changed:
        changed = False
        zone = ndi.binary_dilation(keep, iterations=opt["near"])
        for i in np.unique(lab[zone]):
            if i == 0 or i in kept or sizes[i - 1] < opt["minarea"]:
                continue
            kept.add(i)
            keep |= lab == i
            changed = True
    # fill tiny pinholes inside the character
    filled = ndi.binary_fill_holes(keep)
    pin = filled & ~keep
    plab, pn = ndi.label(pin)
    if pn:
        psz = ndi.sum(pin, plab, range(1, pn + 1))
        keep |= np.isin(plab, np.nonzero(psz < 40)[0] + 1)
    return keep


def extract(name, spec):
    n, box, facing, o = spec
    opt = dict(DEFAULTS, **SHEET_OPTS.get(n, {}))
    opt.update(o)
    im = Image.open(sheet(n)).convert("RGB").crop(box)
    rgb = np.asarray(im).astype(np.int32)
    fg = ~bg_mask(rgb, opt)
    fg = ndi.binary_opening(fg, iterations=1)  # drop 1px JPEG specks
    fg = keep_main(fg, opt)
    ys, xs = np.nonzero(fg)
    y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    rgba = np.dstack([rgb, fg * 255]).astype(np.uint8)[y0:y1, x0:x1]
    sprite = Image.fromarray(rgba, "RGBA")
    if opt["flip"]:
        sprite = sprite.transpose(Image.FLIP_LEFT_RIGHT)
    scale = HEIGHT / sprite.height
    sprite = sprite.resize((max(1, round(sprite.width * scale)), HEIGHT), Image.LANCZOS)
    a = np.asarray(sprite).copy()
    on = a[..., 3] >= 128
    a[..., 3] = np.where(on, 255, 0)
    a[~on, :3] = 0
    sprite = Image.fromarray(a, "RGBA")
    bbox = sprite.getbbox()
    sprite = sprite.crop(bbox)
    if sprite.height != HEIGHT:  # threshold trimmed a row: rescale to exact height
        sprite = sprite.resize((max(1, round(sprite.width * HEIGHT / sprite.height)), HEIGHT),
                               Image.NEAREST)
    return sprite, facing


def contact(sprites, path):
    names = list(sprites)
    cols, cell = 6, max(max(sp.width for sp in sprites.values()), HEIGHT) + 30
    rows = (len(names) + cols - 1) // cols
    sheet_im = Image.new("RGB", (cols * cell * 2, rows * (cell + 14)), (40, 40, 48))
    from PIL import ImageDraw
    d = ImageDraw.Draw(sheet_im)
    for i, nm in enumerate(names):
        sp = sprites[nm]
        cx, cy = (i % cols) * cell * 2, (i // cols) * (cell + 14)
        d.rectangle([cx + cell, cy, cx + 2 * cell - 1, cy + cell - 1], fill=(250, 250, 245))
        for off in (0, cell):
            sheet_im.paste(sp, (cx + off + (cell - sp.width) // 2, cy + cell - 20 - sp.height), sp)
        d.text((cx + 4, cy + cell + 1), nm, fill=(255, 255, 0))
    sheet_im.save(path)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--contact", help="write a contact sheet PNG here")
    ap.add_argument("only", nargs="*", help="only these sprite names")
    args = ap.parse_args()
    os.makedirs(OUT, exist_ok=True)
    manifest_path = os.path.join(OUT, "manifest.json")
    manifest = {}
    if args.only and os.path.exists(manifest_path):
        manifest = json.load(open(manifest_path))
    done = {}
    for name, spec in SPRITES.items():
        if args.only and name not in args.only:
            continue
        sp, facing = extract(name, spec)
        sp.save(os.path.join(OUT, name + ".png"), optimize=True)
        manifest[name] = {"file": name + ".png", "w": sp.width, "h": sp.height, "facing": facing}
        done[name] = sp
        print("%-22s %3dx%d %s" % (name, sp.width, sp.height, facing))
    manifest = {k: manifest[k] for k in SPRITES if k in manifest}
    with open(manifest_path, "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    if args.contact:
        contact(done, args.contact)


if __name__ == "__main__":
    sys.exit(main())
