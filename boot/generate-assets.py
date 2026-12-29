#!/usr/bin/env python3
"""Generate the Veltrix Plymouth theme assets (design3 boot pass, 2026-12-28).

The mark itself is Adnan's, rasterised from the brand-tight SVG with its
original colours untouched (brand-spec rule zero: never recoloured).
Legibility on the black boot field is presentation only: a soft blue halo
behind the mark and a 1px sky edge derived from the mark's own alpha —
the same trick the storyboard uses to keep the navy half readable.

Everything else (dot, slit, bar, password pill, bullet) is drawn here so
the theme is reproducible:  python3 boot/generate-assets.py
Requires: Pillow, and gjs+GdkPixbuf to rasterise the SVG (the repo's own
runtime; no rsvg-convert on the dev host).
"""
import math, subprocess, sys, tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
THEME = ROOT / "boot/plymouth/veltrix"
SVG = ROOT / "ui/shell/assets/veltrix/assets/veltrix-mark-tight.svg"

BLUE = (3, 85, 249)      # #0355F9 brand accent
SKY = (100, 210, 255)    # #64D2FF highlight only
NAVY = (10, 30, 64)      # #0A1E40


def rasterise_mark(width=768):
    js = f"""
imports.gi.versions.GdkPixbuf = '2.0';
const {{ GdkPixbuf }} = imports.gi;
const pb = GdkPixbuf.Pixbuf.new_from_file_at_scale('{SVG}', {width}, -1, true);
pb.savev(ARGV[0], 'png', [], []);
"""
    with tempfile.NamedTemporaryFile(suffix=".png", delete=False) as f:
        out = f.name
    subprocess.run(["gjs", "-c", js, out], check=True)
    return Image.open(out).convert("RGBA")


def radial_glow(size, colour, peak_alpha, falloff=2.2):
    """Soft radial glow, transparent at the edges."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    px = img.load()
    c = size / 2
    for y in range(size):
        for x in range(size):
            d = math.hypot(x - c, y - c) / c
            if d < 1:
                a = int(peak_alpha * (1 - d) ** falloff)
                px[x, y] = (*colour, a)
    return img


def mark_with_glow():
    mark = rasterise_mark(640)                     # 640x463
    pad = 160
    canvas = Image.new("RGBA", (mark.width + pad * 2, mark.height + pad * 2), (0, 0, 0, 0))
    glow = radial_glow(880, BLUE, 90).resize(canvas.size)
    canvas.alpha_composite(glow)
    # 1px sky edge from the mark's own silhouette (presentation, not recolour)
    alpha = mark.split()[3]
    edge = Image.new("RGBA", mark.size, (*SKY, 0))
    grown = alpha.filter(ImageFilter.MaxFilter(3))
    edge.putalpha(Image.composite(Image.new("L", mark.size, 110),
                                  Image.new("L", mark.size, 0),
                                  Image.eval(grown, lambda v: 255 if v else 0))
                  .point(lambda v: v))
    # keep only the ring: grown minus original
    ring = Image.new("L", mark.size, 0)
    rp, gp, ap = ring.load(), grown.load(), alpha.load()
    for y in range(mark.height):
        for x in range(mark.width):
            if gp[x, y] and not ap[x, y]:
                rp[x, y] = 120
    edge.putalpha(ring.filter(ImageFilter.GaussianBlur(0.6)))
    canvas.alpha_composite(edge, (pad, pad))
    canvas.alpha_composite(mark, (pad, pad))
    # The brand slit + centre circle are white cut-outs; on black they need
    # light in them or the centre reads as a hole (storyboard frame 03).
    lit = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    ld = ImageDraw.Draw(lit)
    cxm, cym = pad + 320, pad + 214          # centre circle in the 640x463 mark
    ld.line([cxm, cym, cxm, pad + 452], fill=(190, 225, 255, 200), width=3)
    ld.ellipse([cxm - 6, cym - 6, cxm + 6, cym + 6], fill=(255, 255, 255, 255))
    lit = lit.filter(ImageFilter.GaussianBlur(1.2))
    ld = ImageDraw.Draw(lit)
    ld.ellipse([cxm - 4, cym - 4, cxm + 4, cym + 4], fill=(255, 255, 255, 255))
    canvas.alpha_composite(lit)
    canvas.save(THEME / "mark.png")
    return canvas.size


def dot():
    img = radial_glow(160, BLUE, 255, falloff=1.6)
    d = ImageDraw.Draw(img)
    c = 80
    d.ellipse([c - 7, c - 7, c + 7, c + 7], fill=(190, 225, 255, 255))
    d.ellipse([c - 3, c - 3, c + 3, c + 3], fill=(255, 255, 255, 255))
    img.save(THEME / "dot.png")


def slit():
    """The V slit of light: two bright strokes meeting at the mark's apex.
    Geometry matches the mark box (640x463): apex centre-bottom, arms rising
    to where the mark's inner edges sit. Drawn oversampled, then shrunk."""
    S = 4
    w, h = 640 * S, 463 * S
    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    apex = (320 * S, 430 * S)
    left, right = (150 * S, 90 * S), (490 * S, 90 * S)
    for width, colour in [(120, (*BLUE, 110)), (44, (*SKY, 200)), (14, (235, 246, 255, 255))]:
        d.line([left, apex, right], fill=colour, width=width * S // 4, joint="curve")
    img = img.filter(ImageFilter.GaussianBlur(3 * S))
    # re-draw the hot core after blur so the slit stays a slit, not a smear
    d = ImageDraw.Draw(img)
    d.line([left, apex, right], fill=(240, 248, 255, 255), width=3 * S, joint="curve")
    img.resize((640, 463), Image.LANCZOS).save(THEME / "slit.png")


def bar():
    """Thin progress bar: 420x6 track + gradient fill (cropped by progress)."""
    w, h = 420, 8
    track = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(track)
    d.rounded_rectangle([0, 0, w - 1, h - 1], radius=4, fill=(255, 255, 255, 42),
                        outline=(120, 170, 255, 110), width=1)
    track.save(THEME / "bar-track.png")
    fill = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    for x in range(w):
        t = x / w
        r = int(2 + (100 - 2) * t); g = int(85 + (210 - 85) * t); b = 249
        for y in range(h):
            fill.putpixel((x, y), (r, g, b, 255))
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], radius=4, fill=255)
    fill.putalpha(mask)
    fill.save(THEME / "bar-fill.png")


def pill():
    """LUKS/password pill matching the greeter glass capsule: dark tint
    (22,22,34) at glass alpha, bright rim, radius = half height."""
    w, h, S = 340, 48, 4
    img = Image.new("RGBA", (w * S, h * S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([2 * S, 2 * S, w * S - 2 * S, h * S - 2 * S],
                        radius=(h // 2 - 2) * S, fill=(22, 22, 34, 200),
                        outline=(255, 255, 255, 150), width=2 * S)
    img.resize((w, h), Image.LANCZOS).save(THEME / "pill.png")
    b = Image.new("RGBA", (14, 14), (0, 0, 0, 0))
    ImageDraw.Draw(b).ellipse([2, 2, 12, 12], fill=(232, 232, 237, 255))
    b.save(THEME / "bullet.png")


if __name__ == "__main__":
    THEME.mkdir(parents=True, exist_ok=True)
    print("mark", mark_with_glow())
    dot(); slit(); bar(); pill()
    for p in sorted(THEME.glob("*.png")):
        print(p.name, Image.open(p).size)
