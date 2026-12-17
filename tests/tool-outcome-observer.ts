import type { AgentEvent, AgentLoopConfig, AgentToolResult } from "./types.ts";

export interface ToolOutcomeRecord {
	toolCallId: string;
	toolName: string;
	isError: boolean;
	errorMessage?: string;
	durationMs?: number;
}

function extractText(result: AgentToolResult<any>): string {
	return (result.content ?? [])
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/**
 * Observes finalized tool-call outcomes for an agent loop run.
 *
 * Patched implementation: subscribes to the terminal `tool_execution_end` event
 * emitted by `emitToolExecutionEnd()` in `agent-loop.ts`, which covers every
 * finalized tool call (normal execution, runtime errors, schema validation
 * failures, unknown tools, aborts, and `beforeToolCall` policy blocks) keyed by
 * `toolCallId`, without altering `agent-loop.ts` contracts.
 */
export class ToolOutcomeObserver {
	private readonly records = new Map<string, ToolOutcomeRecord>();

	attachHooks(): Pick<AgentLoopConfig, "afterToolCall"> {
		// Do not record outcomes in `afterToolCall` (`tool_result`), because calls
		// rejected during `prepareToolCall()` never execute or fire `afterToolCall`.
		return {};
	}

	onEvent(event: AgentEvent): void {
		if (event.type !== "tool_execution_end") {
			return;
		}
		this.records.set(event.toolCallId, {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			isError: event.isError,
			...(event.isError ? { errorMessage: extractText(event.result) } : {}),
			...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
		});
	}

	getRecords(): ToolOutcomeRecord[] {
		return Array.from(this.records.values());
	}

	getByToolCallId(toolCallId: string): ToolOutcomeRecord | undefined {
		return this.records.get(toolCallId);
	}

	getFailureCount(): number {
		let count = 0;
		for (const record of this.records.values()) {
			if (record.isError) count++;
		}
		return count;
	}
}
