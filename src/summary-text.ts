// The text of a one-turn answer, across Claude Code's output-limit continuations.
//
// When an answer passes the output token limit, Claude Code keeps the cut-off
// message, sends itself a user message ("Output token limit hit. Resume
// directly…") and continues in a new assistant message. The result's `result`
// field then holds only the last of those messages.

interface SummaryMessage { id?: string; content?: Array<{ type: string; text?: string }> }

export class SummaryText {
	private finished = "";
	private current = "";
	private currentId: string | undefined;
	private pieces = 1;

	/** An assistant record. One message can arrive as several records with the same id;
	 *  a new id with no user message in between replaces the message before it. */
	assistant(message: SummaryMessage | undefined): void {
		if (message?.id !== this.currentId) this.current = "";
		this.currentId = message?.id;
		for (const block of message?.content ?? []) {
			if (block.type === "text" && typeof block.text === "string") this.current += block.text;
		}
	}

	/** A user record: what came before it stands, and the answer goes on after it. */
	user(): void {
		if (this.current) this.pieces++;
		this.finished += this.current;
		this.current = "";
		this.currentId = undefined;
	}

	/** The whole answer. `last` is the result's text: the final message only. */
	text(last?: string): string {
		return this.finished + (last || this.current);
	}

	/** How many messages the answer took; above 1 it passed the output limit. */
	get parts(): number { return this.pieces; }
}
