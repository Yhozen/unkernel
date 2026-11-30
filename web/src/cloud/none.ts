// SPDX-License-Identifier: MIT
// No cloud: the state file stays in this browser's OPFS.
import { openLocal, type CloudRemote } from "./remote.ts";

export const noneRemote = (): CloudRemote => ({
	kind: "none", tracksChanges: false, label: null,
	open: openLocal,
	pull: async () => ({ ms: 0, skipped: true }),
	push: async () => ({ ms: 0, skipped: true }),
});
