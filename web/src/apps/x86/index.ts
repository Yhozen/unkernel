// SPDX-License-Identifier: MIT
// The launcher's x86-64 folder: programs built for Intel and AMD processors
// (Debian's amd64 packages), run by the kernel's own x86 front end beside the
// arm64 ones, their windows on the page's Wayland desktop (../x86.ts).
// One file per app in this folder, listed below in the order it shows them.
import { defineGroup } from "../types.ts";
import galculator from "./galculator.ts";
import gtk3demo from "./gtk3-demo.ts";
import sublime from "./sublime-text.ts";

export default defineGroup({
	id: "x86", title: "x86-64", desc: "Programs for Intel and AMD processors, run beside the arm64 ones",
	// A chip: its body and pins.
	icon: { svg: '<g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/><path d="M10 10h4v4h-4z"/></g>' },
	colors: ["#0ea5e9", "#0c4a6e"],
}, [sublime, galculator, gtk3demo]);
