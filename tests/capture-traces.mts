import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { agentLoop } from "../src/agent-loop.ts";
import { ToolOutcomeObserver } from "../src/tool-outcome-observer.ts";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage, AgentTool } from "../src/types.ts";

function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason,
		timestamp: 1700000000000,
	};
}

function createUserMessage(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1700000000000 };
}

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(m) => m.role === "system" || m.role === "user" || m.role === "assistant" || m.role === "toolResult",
	) as Message[];
}

function summarizeEvent(index: number, event: AgentEvent) {
	switch (event.type) {
		case "message_start":
		case "message_end": {
			const msg = event.message as { role: string; toolCallId?: string; isError?: boolean; stopReason?: string };
			return {
				seq: index,
				type: event.type,
				role: msg.role,
				...(msg.toolCallId ? { toolCallId: msg.toolCallId } : {}),
				...(msg.isError !== undefined ? { isError: msg.isError } : {}),
				...(msg.stopReason ? { stopReason: msg.stopReason } : {}),
			};
		}
		case "tool_execution_start":
			return {
				seq: index,
				type: event.type,
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
		case "tool_execution_end": {
			const text = (event.result.content ?? [])
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			return {
				seq: index,
				type: event.type,
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				isError: event.isError,
				hasDurationMs: event.durationMs !== undefined,
				resultText: text,
			};
		}
		case "turn_end":
			return {
				seq: index,
				type: event.type,
				toolResultCount: event.toolResults.length,
				toolResultErrors: event.toolResults.map((r) => ({ toolCallId: r.toolCallId, isError: r.isError })),
			};
		case "agent_end":
			return {
				seq: index,
				type: event.type,
				totalNewMessages: event.messages.length,
			};
		default:
			return { seq: index, type: event.type };
	}
}

async function captureRun(args: Record<string, unknown>) {
	const toolSchema = obj({ value: str() });
	let executeCount = 0;
	let beforeHookCount = 0;
	let afterHookCount = 0;

	const echoTool: AgentTool<typeof toolSchema, { value: string }> = {
		name: "echo",
		label: "Echo",
		description: "Side-effect-free echo tool requiring string value",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			executeCount++;
			return {
				content: [{ type: "text", text: `echoed: ${params.value}` }],
				details: { value: params.value },
			};
		},
	};

	const patchedObserver = new ToolOutcomeObserver();
	const prePatchObservedIds: string[] = [];

	const config: AgentLoopConfig = {
		model: createModel(),
		convertToLlm: identityConverter,
		beforeToolCall: async () => {
			beforeHookCount++;
			return undefined;
		},
		afterToolCall: async ({ toolCall }) => {
			afterHookCount++;
			prePatchObservedIds.push(toolCall.id);
			return undefined;
		},
	};

	let callIndex = 0;
	const streamFn = () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			if (callIndex === 0) {
				stream.push({
					type: "done",
					reason: "toolUse",
					message: createAssistantMessage(
						[{ type: "toolCall", id: "tool-1", name: "echo", arguments: args }],
						"toolUse",
					),
				});
			} else {
				stream.push({
					type: "done",
					reason: "stop",
					message: createAssistantMessage([{ type: "text", text: "done" }]),
				});
			}
			callIndex++;
		});
		return stream;
	};

	const summaries: Array<Record<string, unknown>> = [];
	const stream = agentLoop([createUserMessage("run echo fixture")], { messages: [], tools: [echoTool] }, config, undefined, streamFn);
	let seq = 0;
	for await (const event of stream) {
		patchedObserver.onEvent(event);
		summaries.push(summarizeEvent(seq++, event));
	}
	await stream.result();

	return {
		args,
		executeCount,
		beforeHookCount,
		afterHookCount,
		prePatchObservedIds,
		patchedObserverRecords: patchedObserver.getRecords(),
		events: summaries,
	};
}

const outDir = resolve(process.argv[2] ?? ".");
const baseline = await captureRun({ value: "hello" });
const fault = await captureRun({});

writeFileSync(resolve(outDir, "baseline-events.jsonl"), baseline.events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
writeFileSync(resolve(outDir, "fault-events.jsonl"), fault.events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

// Align event timelines ignoring only the intentional single-variable `args` payload difference
let lastCommonSeq = -1;
let firstDivergenceSeq = -1;
const len = Math.min(baseline.events.length, fault.events.length);
for (let i = 0; i < len; i++) {
	const b = baseline.events[i];
	const f = fault.events[i];
	const bNorm = { ...b };
	const fNorm = { ...f };
	// For tool_execution_start, the input args differ by design (the single manipulated variable);
	// structural type/toolCallId/toolName remain identical.
	if (bNorm.type === "tool_execution_start" && fNorm.type === "tool_execution_start") {
		delete bNorm.args;
		delete fNorm.args;
	}
	if (JSON.stringify(bNorm) === JSON.stringify(fNorm)) {
		lastCommonSeq = i;
	} else {
		firstDivergenceSeq = i;
		break;
	}
}

const alignment = {
	singleVariableChange: {
		baselineArgs: baseline.args,
		faultArgs: fault.args,
	},
	lastCommonStructuralEvent: {
		seq: lastCommonSeq,
		baseline: baseline.events[lastCommonSeq],
		fault: fault.events[lastCommonSeq],
		note: "tool_execution_start is emitted BEFORE prepareToolCall() validates arguments; only the input args field differs by experimental design.",
	},
	firstOutcomeDivergenceEvent: {
		seq: firstDivergenceSeq,
		baseline: baseline.events[firstDivergenceSeq],
		fault: fault.events[firstDivergenceSeq],
	},
	counters: {
		baseline: {
			executeCount: baseline.executeCount,
			beforeHookCount: baseline.beforeHookCount,
			afterHookCount: baseline.afterHookCount,
			prePatchObserverCount: baseline.prePatchObservedIds.length,
			patchedObserverCount: baseline.patchedObserverRecords.length,
		},
		fault: {
			executeCount: fault.executeCount,
			beforeHookCount: fault.beforeHookCount,
			afterHookCount: fault.afterHookCount,
			prePatchObserverCount: fault.prePatchObservedIds.length,
			patchedObserverCount: fault.patchedObserverRecords.length,
		},
	},
};

writeFileSync(resolve(outDir, "event-alignment.json"), JSON.stringify(alignment, null, 2) + "\n", "utf8");
console.log(JSON.stringify(alignment, null, 2));
