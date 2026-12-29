import GLib from "gi://GLib"
import Gio from "gi://Gio"
import { callConn } from "./dbus"

// Set by bin/veltrix-settings BEFORE GJS imports any service; stripped from children.
export const isSettingsProcess = GLib.getenv("VELTRIX_SETTINGS_PROCESS") === "1"

/** No activation or replay: these actions need the current live shell. */
export async function settingsShellRequest(args: string[]): Promise<string> {
    // Video import and playback-cap changes may need a full FFmpeg transcode.
    const preparesMedia = args[0] === "settingsWallpaper" && (args[1] === "caps" ||
        (args[1] === "set" && /\.(mp4|webm|gif|m4v|mov)$/i.test(args[2] ?? "")))
    const result = await callConn(Gio.DBus.session, "org.veltrix.Shell", "/org/veltrix/Shell",
        "org.veltrix.Shell", "Request", new GLib.Variant("(as)", [args]),
        new GLib.VariantType("(s)"), Gio.DBusCallFlags.NO_AUTO_START, preparesMedia ? 22 * 60_000 : 5000)
    const [text] = result.deep_unpack() as [string]
    if (text.startsWith("error:")) throw Error(text.slice(6).trim())
    return text
}
