import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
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
	return {
		role: "user",
		content: text,
		timestamp: 1700000000000,
	};
}

function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(m) => m.role === "system" || m.role === "user" || m.role === "assistant" || m.role === "toolResult",
	) as Message[];
}

interface SingleToolRunOptions {
	toolCallId?: string;
	toolName?: string;
	arguments: Record<string, string>;
	beforeToolCall?: AgentLoopConfig["beforeToolCall"];
	throwInExecute?: string;
}

async function runSingleToolFixture(options: SingleToolRunOptions) {
	const toolSchema = obj({ value: str() });
	let executeCount = 0;
	let beforeHookCount = 0;
	let afterHookCount = 0;
	const executedValues: string[] = [];

	const echoTool: AgentTool<typeof toolSchema, { value: string }> = {
		name: "echo",
		label: "Echo",
		description: "Side-effect-free echo tool requiring string value",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			executeCount++;
			executedValues.push(params.value);
			if (options.throwInExecute) {
				throw new Error(options.throwInExecute);
			}
			return {
				content: [{ type: "text", text: `echoed: ${params.value}` }],
				details: { value: params.value },
			};
		},
	};

	const observer = new ToolOutcomeObserver();
	const observerHooks = observer.attachHooks();

	const context: AgentContext = {
		messages: [],
		tools: [echoTool],
	};

	const config: AgentLoopConfig = {
		model: createModel(),
		convertToLlm: identityConverter,
		beforeToolCall: async (ctx, signal) => {
			beforeHookCount++;
			return options.beforeToolCall ? options.beforeToolCall(ctx, signal) : undefined;
		},
		afterToolCall: async (ctx, signal) => {
			afterHookCount++;
			return observerHooks.afterToolCall ? observerHooks.afterToolCall(ctx, signal) : undefined;
		},
	};

	const toolCallId = options.toolCallId ?? "tool-1";
	const toolName = options.toolName ?? "echo";
	let callIndex = 0;
	const streamFn = () => {
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			if (callIndex === 0) {
				const message = createAssistantMessage(
					[{ type: "toolCall", id: toolCallId, name: toolName, arguments: options.arguments }],
					"toolUse",
				);
				stream.push({ type: "done", reason: "toolUse", message });
			} else {
				const message = createAssistantMessage([{ type: "text", text: "done" }]);
				stream.push({ type: "done", reason: "stop", message });
			}
			callIndex++;
		});
		return stream;
	};

	const events: AgentEvent[] = [];
	const stream = agentLoop([createUserMessage("run echo fixture")], context, config, undefined, streamFn);
	for await (const event of stream) {
		events.push(event);
		observer.onEvent(event);
	}
	const messages = await stream.result();
	const toolResultMessage = messages.find((m): m is ToolResultMessage => m.role === "toolResult");
	const endEvent = events.find((e) => e.type === "tool_execution_end");

	return {
		executeCount,
		beforeHookCount,
		afterHookCount,
		executedValues,
		events,
		messages,
		toolResultMessage,
		endEvent,
		observer,
	};
}

describe("ToolOutcomeObserver across valid, missing-arg, and boundary tool paths", () => {
	it("baseline: executes tool once and observes success for valid required arguments", async () => {
		const run = await runSingleToolFixture({
			toolCallId: "tool-1",
			toolName: "echo",
			arguments: { value: "hello" },
		});

		expect(run.executeCount).toBe(1);
		expect(run.executedValues).toEqual(["hello"]);
		expect(run.beforeHookCount).toBe(1);
		expect(run.afterHookCount).toBe(1);

		expect(run.endEvent?.type).toBe("tool_execution_end");
		if (run.endEvent?.type === "tool_execution_end") {
			expect(run.endEvent.toolCallId).toBe("tool-1");
			expect(run.endEvent.isError).toBe(false);
		}
		expect(run.toolResultMessage?.toolCallId).toBe("tool-1");
		expect(run.toolResultMessage?.isError).toBe(false);

		const observed = run.observer.getByToolCallId("tool-1");
		expect(observed).toBeDefined();
		expect(observed?.isError).toBe(false);
		expect(run.observer.getFailureCount()).toBe(0);
	});

	it("fault: rejects missing required field before execution and still observes failure by toolCallId", async () => {
		const run = await runSingleToolFixture({
			toolCallId: "tool-1",
			toolName: "echo",
			arguments: {},
		});

		// Single-variable fault: missing required `value` stops in prepareToolCall()
		expect(run.executeCount).toBe(0);
		expect(run.beforeHookCount).toBe(0);
		expect(run.afterHookCount).toBe(0);

		expect(run.endEvent?.type).toBe("tool_execution_end");
		if (run.endEvent?.type === "tool_execution_end") {
			expect(run.endEvent.toolCallId).toBe("tool-1");
			expect(run.endEvent.isError).toBe(true);
			expect(run.endEvent.durationMs).toBeUndefined();
		}
		expect(run.toolResultMessage?.toolCallId).toBe("tool-1");
		expect(run.toolResultMessage?.isError).toBe(true);

		// Key regression assertion: observer must not miss pre-execution validation failures
		const observed = run.observer.getByToolCallId("tool-1");
		expect(observed).toBeDefined();
		expect(observed?.isError).toBe(true);
		expect(observed?.errorMessage).toContain('Validation failed for tool "echo"');
		expect(run.observer.getFailureCount()).toBe(1);
	});

	it("boundary: observes unknown-tool failures without executing any tool", async () => {
		const run = await runSingleToolFixture({
			toolCallId: "tool-unknown",
			toolName: "nonexistent",
			arguments: { value: "hello" },
		});

		expect(run.executeCount).toBe(0);
		expect(run.beforeHookCount).toBe(0);
		expect(run.afterHookCount).toBe(0);

		const observed = run.observer.getByToolCallId("tool-unknown");
		expect(observed).toBeDefined();
		expect(observed?.isError).toBe(true);
		expect(observed?.errorMessage).toContain("Tool nonexistent not found");
		expect(run.observer.getFailureCount()).toBe(1);
	});

	it("boundary: observes beforeToolCall policy blocks without executing the tool", async () => {
		const run = await runSingleToolFixture({
			toolCallId: "tool-blocked",
			toolName: "echo",
			arguments: { value: "hello" },
			beforeToolCall: async () => ({ block: true, reason: "Blocked by test policy" }),
		});

		expect(run.executeCount).toBe(0);
		expect(run.beforeHookCount).toBe(1);
		expect(run.afterHookCount).toBe(0);

		const observed = run.observer.getByToolCallId("tool-blocked");
		expect(observed).toBeDefined();
		expect(observed?.isError).toBe(true);
		expect(observed?.errorMessage).toContain("Blocked by test policy");
		expect(run.observer.getFailureCount()).toBe(1);
	});

	it("boundary: observes runtime exceptions thrown inside execute() once without duplicate counting", async () => {
		const run = await runSingleToolFixture({
			toolCallId: "tool-runtime-err",
			toolName: "echo",
			arguments: { value: "boom" },
			throwInExecute: "Simulated disk failure",
		});

		expect(run.executeCount).toBe(1);
		expect(run.beforeHookCount).toBe(1);
		expect(run.afterHookCount).toBe(1);

		const observed = run.observer.getByToolCallId("tool-runtime-err");
		expect(observed).toBeDefined();
		expect(observed?.isError).toBe(true);
		expect(observed?.errorMessage).toContain("Simulated disk failure");
		expect(run.observer.getRecords()).toHaveLength(1);
		expect(run.observer.getFailureCount()).toBe(1);
	});
});
