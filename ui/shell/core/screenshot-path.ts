// screenshot-path.ts — where an agent-requested screenshot may be written (A14).
//
// The screenshot IPC action takes a path from the agent and hands it to grim
// (Hyprland) or Hyalo, both of which overwrite whatever is there. With only
// the `allow-screenshot` consent in front of it, that consent quietly meant
// "clobber any file the user can write, with PNG bytes" — ~/.bashrc,
// hyprland-user.lua, a document. The consent is for SEEING the screen, not
// for writing arbitrary files, so the path is confined here, in the shell,
// before either backend is asked:
//
//   - the file must land inside the screenshots directory
//     (~/Pictures/Screenshots; the shell's own screenshot widget saves to
//     ~/Pictures, and agent captures get their own folder inside it so a
//     refused/allowed name is never one of the user's own pictures);
//   - a relative name is read as a name INSIDE that directory;
//   - `..` traversal, an absolute path outside it, a target that already
//     exists and a symlinked target or parent are all refused, and the
//     refusal is the error the caller gets back;
//   - the name must end in .png — the bytes are PNG whatever it is called,
//     and a screenshot called `notes.txt` is a trap for whoever opens it.
//
// The resolver is pure (the filesystem questions are injected) so the rules
// can be exercised without a session; `reserveScreenshotPath` is the Gio
// half the shell actually calls. It also CREATES the file empty, with
// create() — which fails rather than following a symlink or replacing an
// existing file — so the check and the write are not two moments an
// attacker (or a racing agent) can slip a symlink between: grim/Hyalo then
// overwrite our own empty placeholder. A failed capture removes it again
// (`discardScreenshotPlaceholder`), so a refusal never leaves litter.

import GLib from "gi://GLib"
import Gio from "gi://Gio"

export interface ScreenshotPathFs {
    /** Does anything (file, dir, symlink — even a dangling one) sit here? */
    exists(path: string): boolean
    /** Is this path itself a symlink? */
    isSymlink(path: string): boolean
}

export type ScreenshotPathResult =
    | { ok: true; path: string }
    | { ok: false; error: string }

/** `~/Pictures/Screenshots`, honouring a relocated XDG pictures directory. */
export function screenshotsDir(): string {
    const pictures = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES)
        ?? GLib.build_filenamev([GLib.get_home_dir(), "Pictures"])
    return GLib.build_filenamev([pictures, "Screenshots"])
}

const refuse = (error: string): ScreenshotPathResult => ({ ok: false, error })

/**
 * Resolve an agent-supplied screenshot path inside `dir`, or refuse it.
 * `requested` empty/undefined picks the timestamped default name, the same
 * shape the screenshot widget and the keybinds use.
 */
export function resolveScreenshotPath(
    requested: string | undefined | null,
    dir: string,
    fs: ScreenshotPathFs,
    now: Date = new Date(),
): ScreenshotPathResult {
    const stamp = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19)
    const name = (requested ?? "").trim() || `Screenshot_${stamp}.png`

    if (name.includes("\0")) return refuse("screenshot path contains a NUL byte")

    // Normalise `.`/`..` by hand: GLib has no path canonicaliser that does
    // not also resolve symlinks, and a `..` that stays inside the directory
    // (`sub/../shot.png`) is still a path the caller did not need — refuse
    // every `..` rather than reasoning about where it lands.
    const parts = name.split("/")
    if (parts.some(p => p === ".."))
        return refuse(`screenshot path "${name}" traverses outside the screenshots directory`)

    const joined = name.startsWith("/")
        ? name
        : `${dir}/${name.replace(/^\.\//, "")}`
    const clean = joined.split("/").filter(p => p !== "" && p !== ".").join("/")
    const target = `/${clean}`
    const cleanDir = `/${dir.split("/").filter(p => p !== "" && p !== ".").join("/")}`

    if (target === cleanDir || !target.startsWith(`${cleanDir}/`))
        return refuse(
            `screenshot path "${name}" is outside the screenshots directory (${cleanDir}); ` +
            `pass a plain file name, or a path inside it`)
    if (!/\.png$/i.test(target))
        return refuse(`screenshot path "${name}" must end in .png`)

    // Every component from the screenshots directory down to the file: a
    // symlinked parent would put the write wherever the link points, which
    // is the traversal above wearing a different coat.
    const rel = target.slice(cleanDir.length + 1).split("/")
    let walked = cleanDir
    for (const part of rel.slice(0, -1)) {
        walked = `${walked}/${part}`
        if (fs.isSymlink(walked))
            return refuse(`screenshot path "${name}" passes through a symlink (${walked})`)
    }
    if (fs.isSymlink(target) || fs.exists(target))
        return refuse(`screenshot path "${name}" already exists; refusing to overwrite it`)

    return { ok: true, path: target }
}

const gioFs: ScreenshotPathFs = {
    exists: path => Gio.File.new_for_path(path).query_exists(null),
    isSymlink: path => {
        try {
            const info = Gio.File.new_for_path(path).query_info(
                "standard::is-symlink", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
            return info.get_is_symlink()
        } catch { return false }
    },
}

/**
 * Resolve, make the directory, and reserve the file empty. Throws with the
 * refusal reason — the IPC action surfaces it to the caller verbatim.
 * Returns the path to hand the backend.
 */
export function reserveScreenshotPath(requested?: string | null): string {
    const dir = screenshotsDir()
    const resolved = resolveScreenshotPath(requested, dir, gioFs)
    if (resolved.ok === false) throw new Error(resolved.error)
    const parent = Gio.File.new_for_path(resolved.path).get_parent()
    try { parent?.make_directory_with_parents(null) }
    catch (e: any) {
        if (!e?.matches?.(Gio.io_error_quark(), Gio.IOErrorEnum.EXISTS)) throw e
    }
    // The resolver already refused an existing/symlinked target; create()
    // (no REPLACE) is the atomic half — if the file appeared since, or is
    // a symlink planted since, this fails instead of following it.
    try {
        Gio.File.new_for_path(resolved.path)
            .create(Gio.FileCreateFlags.NONE, null)
            .close(null)
    } catch (e: any) {
        throw new Error(
            `screenshot path "${resolved.path}" could not be reserved ` +
            `(it may have just been created): ${e?.message ?? e}`)
    }
    return resolved.path
}

/**
 * The backends' own guard (HyprlandState/HyaloState `screenshot`): the IPC
 * action reserves the path first, so by the time a backend sees it the file
 * exists — empty, ours. This re-checks everything except existence, so a
 * future shell caller that skips `reserveScreenshotPath` still cannot aim
 * grim/Hyalo outside the screenshots directory or through a symlink.
 */
export function assertScreenshotPath(path: string): void {
    const resolved = resolveScreenshotPath(
        path, screenshotsDir(), { exists: () => false, isSymlink: gioFs.isSymlink })
    if (resolved.ok === false) throw new Error(resolved.error)
}

/** Remove the empty placeholder after a failed capture. Only ever called
 *  with a path `reserveScreenshotPath` returned, and only deletes a file
 *  that is still empty — a capture that wrote bytes and then errored keeps
 *  its picture. */
export function discardScreenshotPlaceholder(path: string): void {
    try {
        const file = Gio.File.new_for_path(path)
        const info = file.query_info("standard::size", Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null)
        if (info.get_size() === 0) file.delete(null)
    } catch { /* already gone — nothing to clean */ }
}
