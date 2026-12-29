#!/usr/bin/env python3
"""Headless preview of the Plymouth boot animation (design3).

Renders the same timeline constants as veltrix.script (the test fails if
they drift) at 1280x720: frame sequence PNGs, a storyboard-vs-frames
side-by-side, and an mp4. Progress in the preview is simulated for the
render only — on a real boot the bar shows Plymouth's reported progress.
"""
import subprocess
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
THEME = ROOT / "boot/plymouth/veltrix"
OUT = ROOT / "screenshots-macos/design3/boot"
W, H = 1280, 720

# Timeline (seconds) — must match veltrix.script.
DOT_END = 0.30
SLIT_END = 0.70
MARK_END = 1.20
BAR_IN = 1.00
REVERSE_LEN = 0.90


def clamp01(v): return max(0.0, min(1.0, v))
def ease(v):
    v = clamp01(v)
    return v * v * (3 - 2 * v)


def scaled(name, w):
    img = Image.open(THEME / name).convert("RGBA")
    return img.resize((w, round(img.height * w / img.width)), Image.LANCZOS)


def paste_alpha(base, img, xy, alpha):
    if alpha <= 0:
        return
    layer = img.copy()
    layer.putalpha(layer.split()[3].point(lambda a: int(a * alpha)))
    base.alpha_composite(layer, xy)


def frame(t, progress=0.0, password=False, reverse=False):
    img = Image.new("RGBA", (W, H), (0, 0, 0, 255))
    cx, cy = W // 2, H // 2
    mark = scaled("mark.png", min(int(W * 0.52), 960))
    slit = scaled("slit.png", int(mark.width * 640 / 960))
    dot = scaled("dot.png", 120)
    my = cy - mark.height // 2 - int(H * 0.04)
    if reverse:
        p = clamp01(t / REVERSE_LEN)
        a_mark = 1 - ease(p * 2)
        a_slit = ease(p * 2) * (1 - ease((p - 0.45) * 2.2))
        a_dot = ease((p - 0.55) * 2.5) * (1 - ease((p - 0.85) * 6))
        a_bar = 0
    else:
        a_dot = ease(t / 0.18) * (1 - ease((t - DOT_END) / 0.25))
        a_slit = ease((t - DOT_END) / (SLIT_END - DOT_END)) * (1 - ease((t - SLIT_END) / 0.35))
        a_mark = ease((t - SLIT_END) / (MARK_END - SLIT_END))
        a_bar = ease((t - BAR_IN) / 0.3)
    if password:
        a_mark, a_dot, a_slit, a_bar = 1, 0, 0, 0
    paste_alpha(img, mark, (cx - mark.width // 2, my), a_mark)
    paste_alpha(img, slit, (cx - slit.width // 2, cy - slit.height // 2 - int(H * 0.04)), a_slit)
    paste_alpha(img, dot, (cx - 60, cy - 60 - int(H * 0.04)), a_dot)
    bar_w = min(int(W * 0.42), 420)
    bar_x, bar_y = cx - bar_w // 2, int(cy + mark.height * 0.38)
    track = Image.open(THEME / "bar-track.png").convert("RGBA").resize((bar_w, 8))
    fill = Image.open(THEME / "bar-fill.png").convert("RGBA").resize((bar_w, 8))
    paste_alpha(img, track, (bar_x, bar_y), a_bar)
    fw = max(1, int(bar_w * clamp01(progress)))
    paste_alpha(img, fill.crop((0, 0, fw, 8)), (bar_x, bar_y), a_bar)
    if password:
        pill = scaled("pill.png", 340)
        paste_alpha(img, pill, (cx - 170, bar_y + 36), 1)
        bullet = Image.open(THEME / "bullet.png").convert("RGBA")
        n = 7
        sx = cx - (n * 20 - 6) // 2
        for i in range(n):
            paste_alpha(img, bullet, (sx + i * 20, bar_y + 53), 1)
        d = ImageDraw.Draw(img)
        try:
            font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 17)
        except OSError:
            font = ImageFont.load_default()
        label = "Enter passphrase for disk:"
        tw = d.textlength(label, font=font)
        d.text((cx - tw / 2, bar_y + 8), label, fill=(232, 232, 237), font=font)
    return img.convert("RGB")


def main():
    (OUT / "frames").mkdir(parents=True, exist_ok=True)
    shots = [
        ("01-dot", frame(0.15)),
        ("02-slit", frame(0.55)),
        ("03-mark", frame(1.20)),
        ("04-progress-50", frame(2.0, progress=0.5)),
        ("05-password-pill", frame(2.0, password=True)),
        ("06-shutdown-reverse", frame(0.55, reverse=True)),
    ]
    for name, img in shots:
        img.save(OUT / "frames" / f"{name}.png")
    # Side-by-side: storyboard on top, rendered frames below.
    board = Image.open(ROOT / "design-reference/boot-animation-storyboard.webp").convert("RGB")
    bw = 1920
    board = board.resize((bw, round(board.height * bw / board.width)), Image.LANCZOS)
    thumbs = [img.resize((bw // 3, round(H * (bw // 3) / W)), Image.LANCZOS) for _, img in shots]
    sheet = Image.new("RGB", (bw, board.height + thumbs[0].height * 2 + 24), (0, 0, 0))
    sheet.paste(board, (0, 0))
    for i, th in enumerate(thumbs):
        sheet.paste(th, ((i % 3) * (bw // 3), board.height + 12 + (i // 3) * (th.height + 6)))
    sheet.save(OUT / "side-by-side.png")
    # Preview mp4: boot 0->2.6s (progress simulated), hold, reverse shutdown.
    tmp = OUT / "frames" / "_seq"
    tmp.mkdir(exist_ok=True)
    idx = 0
    for i in range(78):  # 2.6s at 30fps
        t = i / 30
        frame(t, progress=clamp01((t - BAR_IN) / 1.6)).save(tmp / f"{idx:04d}.png"); idx += 1
    for i in range(15):
        frame(2.6, progress=1.0).save(tmp / f"{idx:04d}.png"); idx += 1
    for i in range(27):  # reverse
        frame(i / 30, reverse=True).save(tmp / f"{idx:04d}.png"); idx += 1
    subprocess.run(["ffmpeg", "-y", "-framerate", "30", "-i", str(tmp / "%04d.png"),
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18",
                    str(OUT / "preview.mp4")], check=True, capture_output=True)
    for p in tmp.glob("*.png"):
        p.unlink()
    tmp.rmdir()
    print("frames + side-by-side + preview.mp4 written to", OUT)


if __name__ == "__main__":
    main()
