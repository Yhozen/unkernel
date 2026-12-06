// SPDX-License-Identifier: MIT
// GTK 3's demo program, Debian's amd64 build (gtk-3-examples), as an x86-64
// program on the kernel's x86 front end (../x86.ts): every GTK 3 widget, with
// the source of each demo. librsvg's loader is asked for by name (Adwaita's
// icons are SVG, as for the Desktop folder's apps).
import type { TerminalApp } from "../types.ts";
import { X86_SH } from "../x86.ts";

export default {
	id: "x86-gtk3-demo",
	title: "GTK demo (x86-64)",
	desc: "GTK 3's widget demos, amd64 build, run as an x86-64 program",
	// Three widgets: a button, a slider and a check box (crafted).
	icon: { svg: '<path fill-rule="evenodd" d="M4 4h16a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm3 2.2v1.6h10V6.2ZM3 14.2h18v1.6H3Zm9-2.2a3 3 0 1 1 0 6 3 3 0 0 1 0-6Z"/>' },
	colors: ["#0ea5e9", "#0c4a6e"],
	needs: { net: true, wayland: true },
	packages: { debian: [] },
	files: { "x86.sh": { content: X86_SH, mode: 0o755 } },
	commands: ["./x86.sh gtk-3-examples librsvg2-common -- gtk3-demo"],
	waylandIds: ["gtk3-demo"],
} satisfies TerminalApp;
