// SPDX-License-Identifier: MIT
// The custom elements src/cloud-ui/ defines (Effect UI), as JSX tags for the React page.
import type { DetailedHTMLProps, HTMLAttributes } from "react";

type El = DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement>;
declare module "react" {
	namespace JSX {
		interface IntrinsicElements {
			"kw-history": El;
		}
	}
}
