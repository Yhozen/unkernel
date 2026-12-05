// SPDX-License-Identifier: MIT
// Sublime Text, the x64 Linux build from sublimetext.com, as it is: a
// commercial program that exists only as a binary, run as an x86-64 program
// on the kernel's x86 front end (../x86.ts), its window on the page's Wayland
// desktop (Debian).
//
// Nothing of Sublime Text is in the page or in Debian: the page fetches the
// vendor's tarball (16 MiB; the build and SHA-256 below are this app's pin)
// from download.sublimetext.com and pushes it into this directory;
// sublime.sh unpacks it once into ~/.local/sublime_text-<build> and deletes
// it. When the page could not fetch it, sublime.sh does. It is unregistered:
// Sublime Text may be evaluated for free, and says so in its title.
//
// The packages are what the binary links (libGL, libX11) and what it loads
// when it starts (GTK 3), amd64 builds from Debian multiarch. sublime.sh
// starts it with --detached, the flag of the copy that otherwise leaves the
// terminal, so it stays in the foreground and the tab is its log.
import type { TerminalApp } from "../types.ts";
import { X86_SH } from "../x86.ts";

const BUILD = "4200";
const NAME = `sublime_text_build_${BUILD}_x64.tar.xz`;
const URL = `https://download.sublimetext.com/${NAME}`;
const SHA256 = "36f69c551ad18ee46002be4d9c523fe545d93b67fea67beea731e724044b469f";
const SIZE = 16340980;
const APP = `$HOME/.local/sublime_text-${BUILD}`;

const SUBLIME_SH = String.raw`#!/bin/sh
# Sublime Text ${BUILD} (x64) in a window on the page. Written by the unkernel
# launcher's Sublime Text app.
#   ./sublime.sh [sublime_text arguments, files to open]
# The first run unpacks the tarball into ~/.local/sublime_text-${BUILD}; delete
# that directory to unpack it again.
set -e
NAME=${NAME}
SHA=${SHA256}
APP=${APP}
B='\033[1m' R='\033[31m' N='\033[0m'
die() { printf "$R%s$N\n" "$*" >&2; exit 1; }

if [ ! -x "$APP/sublime_text" ]; then
	if ! echo "$SHA  $NAME" | sha256sum -c --quiet 2>/dev/null; then
		printf "$B%s$N\n" "Fetching Sublime Text ${BUILD} (x64 tarball, 16 MiB)"
		rm -f "$NAME"
		curl -fL# -o "$NAME" "${URL}"
		echo "$SHA  $NAME" | sha256sum -c --quiet || { rm -f "$NAME"; die "Sublime Text: wrong SHA-256, deleted"; }
	fi
	echo "Unpacking..."
	rm -rf sublime_text
	tar -xJf "$NAME"
	mkdir -p "$(dirname "$APP")"
	rm -rf "$APP" && mv sublime_text "$APP" && rm -f "$NAME"
	printf "$B%s$N\n" "Sublime Text is in $APP"
fi
# --detached: what sublime_text passes to the copy of itself it leaves the
# terminal with; given here, it stays in the foreground, so this script lasts
# as long as the editor (the launcher closes the tab of an app that ended,
# and the hangup would take a detached editor with it).
exec ./x86.sh libgtk-3-0t64 libgl1 libx11-6 -- "$APP/sublime_text" --detached "$@"
`;

export default {
	id: "x86-sublime-text",
	title: "Sublime Text (x86-64)",
	desc: "The editor's x64 build from sublimetext.com, unmodified, run as an x86-64 program; its tarball (16 MiB) is fetched on first run",
	// A page of code: the sheet and its lines (crafted).
	icon: { svg: '<path fill-rule="evenodd" d="M6 2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm1.5 4v1.6h6V6Zm2 3.6v1.6h7V9.6Zm0 3.6v1.6h5v-1.6Zm-2 3.6v1.6h8v-1.6Z"/>' },
	colors: ["#f59e0b", "#7c2d12"],
	needs: { net: true, wayland: true },
	packages: { debian: ["curl", "ca-certificates", "xz-utils"] },
	files: { "x86.sh": { content: X86_SH, mode: 0o755 }, "sublime.sh": { content: SUBLIME_SH, mode: 0o755 } },
	downloads: [{ url: URL, sha256: SHA256, size: SIZE, path: NAME, unless: `test -x "${APP}/sublime_text"` }],
	commands: ["./sublime.sh"],
	waylandIds: ["sublime_text"],
} satisfies TerminalApp;
