// SPDX-License-Identifier: MIT
// x86-64 programs on the page's desktop (Debian), run by the kernel itself:
// an x86-64 ELF program is a task of kwemu's x86 front end (src/x64), beside
// the arm64 ones (.agents/x64.md, The native front end). x86.sh is what the
// apps of the launcher's x86-64 folder run:
// - Debian's own amd64 builds come from multiarch (`apt-get install
//   NAME:amd64`, into /usr/lib/x86_64-linux-gnu beside the arm64 libraries;
//   the architecture and its package lists are added the first time);
// - the image's binfmt_misc entry for x86_64 (box64, kw-init) is switched
//   off, so exec reaches the kernel's ELF loader; where this kernel has no
//   x86 front end (it refuses a tiny x86-64 program) the entry is switched
//   on again, and the program runs under box64 as before.
// A program whose arm64 build is installed is replaced by its amd64 build
// (one package, one architecture): the apps here name leaf packages only.

/** The script (as an app file, mode 0o755): `./x86.sh [PACKAGE...] -- COMMAND [ARGS...]`. */
export const X86_SH = `#!/bin/sh
# Install Debian's amd64 builds of the packages (the first time), then run
# COMMAND, an x86-64 program, on the kernel's x86-64 front end.
set -e
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; else SUDO=; fi
pkgs=libc6:amd64
while [ $# -gt 0 ] && [ "$1" != -- ]; do pkgs="$pkgs $1:amd64"; shift; done
[ "$1" != -- ] || shift
# Straight to the kernel's loader, the packages' own scripts too (they run
# amd64 programs while apt holds its lock): the image's box64 entry is
# switched off (kw-init switches it on again at the next boot). Whether this
# kernel runs x86-64 itself, a 129-byte x86-64 program that only exits tells:
# where it does not, the entry stays on and all of it runs under box64.
b=/proc/sys/fs/binfmt_misc/x86_64
if [ -e $b ] && grep -qx enabled $b; then
	t=$(mktemp)
	echo f0VMRgIBAQAAAAAAAAAAAAIAPgABAAAAeABAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAEAAOAABAAAAAAAAAAEAAAAFAAAAAAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAAgQAAAAAAAACBAAAAAAAAAAAQAAAAAAAAuDwAAAAx/w8F | base64 -d > "$t"
	chmod +x "$t"
	$SUDO sh -c "echo 0 > $b"
	if ! "$t" 2>/dev/null; then
		echo "x86-64: this kernel has no x86 front end; running under box64" >&2
		$SUDO sh -c "echo 1 > $b"
	fi
	rm -f "$t"
fi
need=
for p in $pkgs; do
	dpkg-query -W -f='\${Status}' "$p" 2>/dev/null | grep -q 'ok installed' || need="$need $p"
done
if [ -n "$need" ]; then
	echo "x86-64: apt-get install$need"
	dpkg --print-foreign-architectures | grep -qx amd64 || $SUDO dpkg --add-architecture amd64
	ls /var/lib/apt/lists/*_binary-amd64_Packages* >/dev/null 2>&1 || $SUDO apt-get update -q
	$SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends $need
fi
exec "$@"
`;
