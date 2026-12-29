// Fixed-five desktop navigation (macOS Spaces copy, 2026-12-28).
//
// Relative switching must step NUMERICALLY through desktops 1..5, empty
// ones included, and stop at the ends. The compositors' own relative form
// (`e+1`/`e-1` on both Hyprland and Hyalo) steps only among workspaces
// that already EXIST — on a fresh session only Desktop 1 exists, so
// Ctrl+Right did literally nothing and the owner could not open Desktop 2.
// Every relative bind therefore routes through the shell
// (`veltrix-ipc focusWorkspace +1`), which resolves the target here.
export const WS_MIN = 1
export const WS_MAX = 5

/** Desktop reached by stepping `step` from `current`, clamped to 1..5. */
export function relativeWorkspace(current: number, step: number): number {
    const from = Number.isFinite(current) && current >= WS_MIN ? current : WS_MIN
    return Math.min(WS_MAX, Math.max(WS_MIN, from + step))
}

/** Parse a relative workspace argument ("+1", "-2"); null if not relative. */
export function parseRelativeWorkspace(arg: string): number | null {
    const m = arg.trim().match(/^([+-])(\d+)$/)
    return m ? parseInt(m[1] + m[2], 10) : null
}
