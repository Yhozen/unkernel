// SPDX-License-Identifier: MIT
// <kw-history>: a synced machine's checkpoints (src/sync/history.ts), newest first, with Save checkpoint (an
// optional label: labelled ones are always kept), Restore and Fork (a new machine from that checkpoint,
// copy on write). An Effect UI component published as a custom
// element in the page's light DOM, so the page's classes style it; Settings' Storage section mounts it
// (components/Settings.tsx). It only renders and emits: "save" { label }, "restore" { seq } and "fork" { seq }; the page
// does the rest (KW.cloud).
import { UiSchema } from "@effect/ui";
import { BrowserHost, Html } from "@effect/ui/html";
import { Effect, Layer, Schema } from "effect";

const Entry = Schema.Struct({
	seq: Schema.Number,
	time: Schema.Number,
	reason: Schema.String,
	label: Schema.optional(Schema.String),
	dname: Schema.String,
	session: Schema.Boolean,
	bytes: Schema.Number,
	rolledBackFrom: Schema.optional(Schema.Number),
	forks: Schema.optional(Schema.Number),
	forkedFrom: Schema.optional(Schema.String),
});
type Entry = typeof Entry.Type;

const Msg = UiSchema.TaggedEnum({
	TypedLabel: { text: Schema.String },
	ClickedSave: {},
	ClickedRestore: { seq: Schema.Number },
	ClickedFork: { seq: Schema.Number },
});
const Events = UiSchema.TaggedEnum({
	Save: { label: Schema.String },
	Restore: { seq: Schema.Number },
	Fork: { seq: Schema.Number },
});

const WHAT: Record<string, string> = {
	auto: "Autosave", suspend: "Suspended", manual: "Saved", handoff: "Moved", "before-rollback": "Before a restore", rollback: "Restored", fork: "Forked",
};

function ago(t: number, now: number): string {
	const s = Math.max(0, Math.round((now - t) / 1000));
	if (s < 45) return "just now";
	if (s < 3600) return `${Math.round(s / 60)} min ago`;
	if (s < 86400) return `${Math.round(s / 3600)} h ago`;
	if (s < 7 * 86400) return `${Math.round(s / 86400)} d ago`;
	return new Date(t).toLocaleDateString();
}

const size = (n: number) => (n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`);

export const History = Html.component({
	name: "KwHistory",
	props: Schema.Struct({ items: Schema.Array(Entry), now: Schema.Number, busy: Schema.Boolean, note: Schema.String }),
	model: Schema.Struct({ label: Schema.String }),
	message: Msg,
	events: Events,
}).make({
	init: () => ({ label: "" }),
	update: {
		TypedLabel: ($, { text }) => $.set({ label: text }),
		ClickedSave: ($) => $.set({ label: "" }).emit(Events.Save({ label: $.model.label.trim() })),
		ClickedRestore: ($, { seq }) => $.emit(Events.Restore({ seq })),
		ClickedFork: ($, { seq }) => $.emit(Events.Fork({ seq })),
	},
	view: (h, model) => {
		const { items, now, busy, note } = h.props;
		const row = (e: Entry, i: number) =>
			h.li.class("group flex items-center gap-3 py-1.5").children(
				h.div.class("flex min-w-0 flex-1 flex-col").children(
					h.div.class("flex min-w-0 items-baseline gap-2").children(
						h.span.class("truncate text-fg").children(e.label ?? (e.reason === "rollback" && e.rolledBackFrom !== undefined ? `Restored #${e.rolledBackFrom}` : WHAT[e.reason] ?? e.reason)),
						e.label ? h.span.class("shrink-0 text-faint").children(WHAT[e.reason] ?? e.reason) : null,
						i === 0 ? h.span.class("shrink-0 text-[11px] text-faint").children("· latest") : null,
					),
					h.span.class("truncate text-[11.5px] text-faint").attr("title", new Date(e.time).toLocaleString()).children(
						`${ago(e.time, now)} · ${e.dname} · ${size(e.bytes)}${e.session ? " · running state" : ""}${e.forkedFrom ? ` · from ${e.forkedFrom}` : ""}${e.forks ? ` · ${e.forks} fork${e.forks > 1 ? "s" : ""}` : ""}`,
					),
				),
				h.button.class("btn btn-sm shrink-0 opacity-70 group-hover:opacity-100").attr("type", "button")
					.attr("title", e.session ? `A new machine from #${e.seq}, resuming its running state (copy on write: nothing is copied)` : `A new machine from #${e.seq}, booting its disk (copy on write: nothing is copied)`)
					.disabled(busy).on("click", Msg.ClickedFork({ seq: e.seq })).children("Fork"),
				h.button.class("btn btn-sm shrink-0 opacity-70 group-hover:opacity-100").attr("type", "button").attr("title", `Go back to #${e.seq}`)
					.disabled(busy).on("click", Msg.ClickedRestore({ seq: e.seq })).children("Restore"),
			);
		return h.div.class("flex flex-col gap-2 text-[12.5px]").children(
			h.div.class("flex items-center gap-2").children(
				h.input.class("field h-8 min-w-0 flex-1 px-2.5 text-[12.5px]").attrs({ type: "text", placeholder: "Label (optional)", "aria-label": "Checkpoint label", maxlength: "80" })
					.value(model.label).disabled(busy).on("input", ({ value }) => Msg.TypedLabel({ text: value })),
				h.button.class("btn btn-sm shrink-0").attr("type", "button").disabled(busy).on("click", Msg.ClickedSave()).children(busy ? "Saving…" : "Save checkpoint"),
			),
			note ? h.p.class("text-[11.5px] text-faint").children(note) : null,
			items.length
				? h.ul.class("flex flex-col divide-y divide-[var(--line,rgba(127,127,127,.15))]").children(...items.map(row))
				: h.p.class("text-muted").children("No checkpoints yet. One is saved on Suspend, and every 10 minutes while the machine changes."),
		);
	},
});

let defined = false;
/** Define <kw-history> (once). */
export function defineHistory(): void {
	if (defined || customElements.get("kw-history")) return;
	defined = true;
	Layer.launch(BrowserHost.defineElement("kw-history", History, { props: { items: [], now: Date.now(), busy: false, note: "" } })).pipe(Effect.runFork);
}
