// SPDX-License-Identifier: MIT
// Galculator, Debian's amd64 build: the same GTK 3 calculator as the Desktop
// folder's, as an x86-64 program on the kernel's x86 front end (../x86.ts),
// its window on the page's Wayland desktop.
import type { TerminalApp } from "../types.ts";
import { X86_SH } from "../x86.ts";

export default {
	id: "x86-galculator",
	title: "Calculator (x86-64)",
	desc: "Galculator's amd64 build, run as an x86-64 program",
	// A calculator: the display and the keys (crafted).
	icon: { svg: '<path fill-rule="evenodd" d="M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm1 2.5v4h8v-4ZM8 11v2h2v-2Zm3 0v2h2v-2Zm3 0v2h2v-2Zm-6 3.5v2h2v-2Zm3 0v2h2v-2Zm3 0V20h2v-5.5ZM8 18v2h2v-2Zm3 0v2h2v-2Z"/>' },
	colors: ["#0ea5e9", "#0c4a6e"],
	needs: { net: true, wayland: true },
	packages: { debian: [] },
	files: { "x86.sh": { content: X86_SH, mode: 0o755 } },
	commands: ["./x86.sh galculator -- galculator"],
	waylandIds: ["galculator"],
} satisfies TerminalApp;
