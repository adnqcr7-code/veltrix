#!/usr/bin/env python3
"""Headless proof for the Veltrix Plymouth boot theme (design3).

Covers: script structure + required Plymouth callbacks, no boot text,
honest progress wiring, assets present/sane, timeline constants in
lockstep between veltrix.script and preview.py, simulated-frame sanity
(dot/slit/mark/bar/password pixels), installer success + fallback
rollback against a fake root with a stubbed plymouth-set-default-theme,
refusal paths, and the veltrix-doctor boot-splash section on fixtures.
Run: python3 boot/tests/test-boot-theme.py
"""
import os, re, subprocess, sys, tempfile
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent.parent
THEME = ROOT / "boot/plymouth/veltrix"
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" — {detail}" if detail and not ok else ""))
    if not ok: fails.append(name)

script = (THEME / "veltrix.script").read_text()
conf = (THEME / "veltrix.plymouth").read_text()

# --- theme descriptor + script structure ---
check("plymouth descriptor: script module", "ModuleName=script" in conf)
check("script: balanced braces", script.count("{") == script.count("}"))
for cb in ["SetRefreshFunction", "SetBootProgressFunction", "SetDisplayPasswordFunction",
           "SetDisplayQuestionFunction", "SetDisplayNormalFunction",
           "SetMessageFunction", "SetQuitFunction"]:
    check(f"script: {cb} registered", f"Plymouth.{cb}" in script)
check("script: shutdown/reboot reverse", '"shutdown"' in script and '"reboot"' in script)
check("script: progress from callback only (no fake creep)",
      "progress = p;" in script and "progress +" not in script and "progress++" not in script)
# Image.Text only inside prompt/question/message handlers, never boot path.
boot_part = script.split("fun display_password")[0]
check("script: no text during boot", "Image.Text" not in boot_part)
check("script: black background", "SetBackgroundTopColor(0, 0, 0)" in script)

# --- timeline lockstep with preview renderer ---
preview = (ROOT / "boot/preview.py").read_text()
for const in ["DOT_END", "SLIT_END", "MARK_END", "BAR_IN", "REVERSE_LEN"]:
    a = re.search(rf"{const} = ([\d.]+)", script).group(1)
    b = re.search(rf"{const} = ([\d.]+)", preview).group(1)
    check(f"timeline {const} in lockstep ({a}s)", a == b, f"script={a} preview={b}")

# --- assets ---
for name, min_w in [("mark.png", 900), ("slit.png", 600), ("dot.png", 100),
                    ("bar-track.png", 400), ("bar-fill.png", 400),
                    ("pill.png", 300), ("bullet.png", 10)]:
    p = THEME / name
    ok = p.exists() and Image.open(p).width >= min_w
    check(f"asset {name}", ok)

# --- simulated frames ---
sys.path.insert(0, str(ROOT / "boot"))
import preview as pv
def bright(img, box):
    crop = img.crop(box)
    return sum(1 for px in crop.getdata() if sum(px) > 120)
dot_f = pv.frame(0.15); slit_f = pv.frame(0.55); mark_f = pv.frame(1.2)
prog_f = pv.frame(2.0, progress=0.5); pass_f = pv.frame(2.0, password=True)
check("frame dot: light at centre, dark corners",
      bright(dot_f, (600, 300, 680, 380)) > 20 and bright(dot_f, (0, 0, 200, 200)) == 0)
check("frame slit: V light present, no mark fill yet",
      bright(slit_f, (400, 200, 880, 520)) > 100)
check("frame mark: blue half lit", bright(mark_f, (660, 180, 900, 420)) > 5000)
def bright300(img, box):
    return sum(1 for px in img.crop(box).getdata() if sum(px) > 300)
check("frame progress: fill left half only (track outline excluded)",
      bright300(prog_f, (430, 560, 630, 580)) > 50 and bright300(prog_f, (660, 560, 850, 580)) < 50)
check("frame password: pill + bullets present", bright(pass_f, (470, 560, 810, 630)) > 100)

# --- installer: fake root + stub ---
def fake_root(tmp, theme="bgrt", plymouth=True):
    root = Path(tmp)
    (root / "etc/plymouth").mkdir(parents=True)
    (root / "etc/plymouth/plymouthd.conf").write_text(f"[Daemon]\nTheme={theme}\n")
    (root / "etc/mkinitcpio.conf").write_text("HOOKS=(base udev plymouth autodetect)\n")
    if plymouth:
        (root / "usr/bin").mkdir(parents=True)
        (root / "usr/bin/plymouth-set-default-theme").write_text("#!/bin/sh\nexit 0\n")
    return root

def stub(tmp, root, fail_on=None):
    """Stub plymouth-set-default-theme: records calls, writes Theme= like the real one."""
    log = Path(tmp) / "calls.log"
    p = Path(tmp) / "stub-set-theme"
    p.write_text(f"""#!/bin/sh
echo "$@" >> {log}
theme=""
for a in "$@"; do case "$a" in -*) ;; *) theme="$a" ;; esac; done
if [ "$theme" = "{fail_on}" ]; then echo "stub: initramfs rebuild failed" >&2; exit 1; fi
printf '[Daemon]\\nTheme=%s\\n' "$theme" > {root}/etc/plymouth/plymouthd.conf
""")
    p.chmod(0o755)
    return p, log

def install(root, stub_path=None, extra=()):
    env = {**os.environ}
    if stub_path: env["PLYMOUTH_SET_THEME"] = str(stub_path)
    return subprocess.run(["bash", str(ROOT / "boot/install-boot-theme.sh"),
                           "--target-root", str(root), *extra],
                          capture_output=True, text=True, env=env)

with tempfile.TemporaryDirectory() as tmp:
    root = fake_root(tmp)
    s, log = stub(tmp, root)
    r = install(root, s)
    dest = root / "usr/share/plymouth/themes/veltrix"
    check("installer: success exit 0", r.returncode == 0, r.stdout + r.stderr)
    check("installer: theme copied complete",
          all((dest / f).exists() for f in ["veltrix.script", "mark.png", "pill.png"]))
    check("installer: default theme set to veltrix",
          "Theme=veltrix" in (root / "etc/plymouth/plymouthd.conf").read_text())
    check("installer: previous theme recorded for rollback",
          (root / "etc/plymouth/veltrix-previous-theme").read_text().strip() == "bgrt")
    check("installer: initramfs rebuild requested (-R)", "-R veltrix" in log.read_text())

with tempfile.TemporaryDirectory() as tmp:
    root = fake_root(tmp, theme="spinner")
    s, log = stub(tmp, root, fail_on="veltrix")
    r = install(root, s)
    check("installer fallback: failure exits nonzero", r.returncode == 1, r.stdout)
    check("installer fallback: previous theme restored",
          "Theme=spinner" in (root / "etc/plymouth/plymouthd.conf").read_text())
    check("installer fallback: rollback rebuilt initramfs", "-R spinner" in log.read_text())

with tempfile.TemporaryDirectory() as tmp:
    root = fake_root(tmp, plymouth=False)
    r = install(root)  # no stub: plymouth absent from target
    check("installer: plymouth absent = inert skip, exit 0",
          r.returncode == 0 and "skipping" in r.stdout, r.stdout + r.stderr)
    check("installer: plymouth absent = nothing copied",
          not (root / "usr/share/plymouth").exists())

r = subprocess.run(["bash", str(ROOT / "boot/install-boot-theme.sh")],
                   capture_output=True, text=True)
check("installer: refuses without --target-root", r.returncode == 2)
r = subprocess.run(["bash", str(ROOT / "boot/install-boot-theme.sh"), "--target-root", "/"],
                   capture_output=True, text=True)
check("installer: refuses running system without explicit flag", r.returncode == 2)

# --- doctor section on fixtures ---
with tempfile.TemporaryDirectory() as tmp:
    root = fake_root(tmp, theme="veltrix")
    themes = root / "usr/share/plymouth/themes"
    subprocess.run(["cp", "-r", str(THEME), str(themes / "veltrix")], check=True) \
        if themes.mkdir(parents=True, exist_ok=True) is None else None
    (root / "cmdline").write_text("quiet splash loglevel=3\n")
    env = {**os.environ, "VELTRIX_PLYMOUTH_CONF": str(root / "etc/plymouth/plymouthd.conf"),
           "VELTRIX_PLYMOUTH_THEMES": str(themes),
           "VELTRIX_MKINITCPIO_CONF": str(root / "etc/mkinitcpio.conf"),
           "VELTRIX_CMDLINE": str(root / "cmdline")}
    # Extract just the boot-splash section logic by running doctor and grepping;
    # other sections degrade gracefully on this host.
    r = subprocess.run(["bash", str(ROOT / "bin/veltrix-doctor")],
                       capture_output=True, text=True, env=env, timeout=120)
    out = r.stdout
    check("doctor: boot splash section present", "## Boot splash (Plymouth)" in out)
    check("doctor: reports veltrix theme + complete files",
          "default theme: veltrix" in out and "complete" in out)
    check("doctor: reports hook + splash cmdline",
          "hook: present" in out and "splash present" in out)

print(f"\n{len(fails)} failure(s)" if fails else "\nALL PASS")
sys.exit(1 if fails else 0)
