export type ProcessStream = "stdout" | "stderr";

export interface LogEntry {
	sequence: number;
	timestamp: number;
	stream: ProcessStream;
	text: string;
}

function utf8Tail(text: string, maxBytes: number): string {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= maxBytes) return text;
	let start = buffer.length - maxBytes;
	while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
	return buffer.subarray(start).toString("utf8");
}

export class LogBuffer {
	readonly maxBytes: number;
	private entries: LogEntry[] = [];
	private bytes = 0;
	private nextSequence = 1;
	discardedBytes = 0;

	constructor(maxBytes: number) {
		this.maxBytes = maxBytes;
	}

	append(stream: ProcessStream, text: string): LogEntry | undefined {
		if (!text) return undefined;
		let value = text;
		let size = Buffer.byteLength(value, "utf8");
		if (size > this.maxBytes) {
			value = utf8Tail(value, this.maxBytes);
			const retained = Buffer.byteLength(value, "utf8");
			this.discardedBytes += this.bytes + size - retained;
			size = retained;
			this.entries = [];
			this.bytes = 0;
		}
		while (this.entries.length > 0 && this.bytes + size > this.maxBytes) {
			const removed = this.entries.shift()!;
			const removedBytes = Buffer.byteLength(removed.text, "utf8");
			this.bytes -= removedBytes;
			this.discardedBytes += removedBytes;
		}
		const entry = { sequence: this.nextSequence++, timestamp: Date.now(), stream, text: value };
		this.entries.push(entry);
		this.bytes += size;
		return entry;
	}

	text(options: { lines?: number; afterSequence?: number } = {}): { text: string; nextSequence: number; discardedBytes: number } {
		const selected = options.afterSequence === undefined
			? this.entries
			: this.entries.filter((entry) => entry.sequence > options.afterSequence!);
		let text = selected.map((entry) => entry.text).join("");
		if (options.lines !== undefined) {
			const lines = text.split(/(?<=\n)/);
			text = lines.slice(-options.lines).join("");
		}
		return { text, nextSequence: this.nextSequence - 1, discardedBytes: this.discardedBytes };
	}

	get sizeBytes(): number { return this.bytes; }
}
