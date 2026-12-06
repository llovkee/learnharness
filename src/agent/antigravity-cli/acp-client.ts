import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

export class AcpRpcError extends Error {
	readonly code: number;
	readonly data: unknown;

	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = "AcpRpcError";
		this.code = code;
		this.data = data;
	}
}

export interface AcpClientHandlers {
	onNotification(method: string, params: unknown): void;
	onRequest(id: string | number, method: string, params: unknown): void;
	onParseError(error: Error): void;
}

type PendingRequest = {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
};

/** Minimal JSON-RPC 2.0 NDJSON client over an `agy acp` child process's stdio. */
export class AcpClient {
	private nextId = 1;
	private readonly pending = new Map<number, PendingRequest>();
	private readonly rl: Interface;
	private closed = false;

	constructor(
		private readonly child: ChildProcessWithoutNullStreams,
		private readonly handlers: AcpClientHandlers,
	) {
		this.rl = createInterface({ input: this.child.stdout });
		this.rl.on("line", (line) => this.handleLine(line));
	}

	request<T = unknown>(method: string, params?: unknown): Promise<T> {
		if (this.closed) return Promise.reject(new Error("ACP client is closed"));
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, {
				resolve: (value) => resolve(value as T),
				reject,
			});
			this.write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
		});
	}

	notify(method: string, params?: unknown): void {
		if (this.closed) return;
		this.write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
	}

	respond(id: string | number, result: unknown): void {
		if (this.closed) return;
		this.write({ jsonrpc: "2.0", id, result });
	}

	respondError(id: string | number, code: number, message: string): void {
		if (this.closed) return;
		this.write({ jsonrpc: "2.0", id, error: { code, message } });
	}

	close(reason = "ACP client closed"): void {
		if (this.closed) return;
		this.closed = true;
		this.rl.close();
		const error = new Error(reason);
		for (const pending of this.pending.values()) {
			pending.reject(error);
		}
		this.pending.clear();
	}

	private write(payload: Record<string, unknown>): void {
		if (this.closed || this.child.stdin.destroyed || !this.child.stdin.writable) return;
		try {
			this.child.stdin.write(`${JSON.stringify(payload)}\n`);
		} catch {
			// stdin close/EPIPE is handled by child close lifecycle
		}
	}

	private handleLine(line: string): void {
		if (this.closed || !line.trim()) return;
		let message: unknown;
		try {
			message = JSON.parse(line);
		} catch (error) {
			this.handlers.onParseError(error instanceof Error ? error : new Error("Malformed ACP JSON line"));
			return;
		}
		if (typeof message !== "object" || message === null || Array.isArray(message)) {
			this.handlers.onParseError(new Error("ACP message must be a JSON object"));
			return;
		}
		const record = message as Record<string, unknown>;
		const hasId = typeof record.id === "number" || typeof record.id === "string";
		const method = typeof record.method === "string" ? record.method : undefined;

		if (hasId && method) {
			this.handlers.onRequest(record.id as string | number, method, record.params);
			return;
		}

		if (hasId && typeof record.id === "number" && this.pending.has(record.id)) {
			const pending = this.pending.get(record.id)!;
			this.pending.delete(record.id);
			if (record.error && typeof record.error === "object") {
				const err = record.error as Record<string, unknown>;
				const code = typeof err.code === "number" ? err.code : -32603;
				const msg = typeof err.message === "string" ? err.message : "ACP request failed";
				pending.reject(new AcpRpcError(code, msg, err.data));
			} else {
				pending.resolve(record.result);
			}
			return;
		}

		if (method) {
			this.handlers.onNotification(method, record.params);
		}
	}
}
