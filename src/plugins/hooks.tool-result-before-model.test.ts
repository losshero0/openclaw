import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHookRunner } from "./hooks.js";
import { addTestHook } from "./hooks.test-helpers.js";
import { createEmptyPluginRegistry, type PluginRegistry } from "./registry.js";
import type {
  PluginHookRegistration,
  PluginHookToolResultBeforeModelContext,
  PluginHookToolResultBeforeModelEvent,
  PluginHookToolResultBeforeModelResult,
} from "./types.js";

function createToolResultMessage(text: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
  } as AgentMessage;
}

function getToolResultText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return "";
  }
  const block = content.find(
    (entry) => entry && typeof entry === "object" && (entry as { type?: unknown }).type === "text",
  ) as { text?: string } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

const stubEvent: PluginHookToolResultBeforeModelEvent = {
  toolName: "read",
  toolCallId: "call_1",
  result: createToolResultMessage("original"),
};

const stubCtx: PluginHookToolResultBeforeModelContext = {
  agentId: "agent-1",
  sessionKey: "session-1",
  sessionId: "session-1-id",
  runId: "run-1",
  toolName: "read",
  toolCallId: "call_1",
};

describe("tool_result_before_model hook", () => {
  let registry: PluginRegistry;

  beforeEach(() => {
    registry = createEmptyPluginRegistry();
  });

  function addHook(params: {
    pluginId: string;
    priority?: number;
    handler: (
      event: PluginHookToolResultBeforeModelEvent,
      ctx: PluginHookToolResultBeforeModelContext,
    ) => PluginHookToolResultBeforeModelResult | void;
  }) {
    addTestHook({
      registry,
      pluginId: params.pluginId,
      hookName: "tool_result_before_model",
      handler: params.handler as PluginHookRegistration["handler"],
      priority: params.priority,
    });
  }

  it("replaces the canonical tool result for a single hook", () => {
    const replacement = createToolResultMessage("replacement");
    addHook({
      pluginId: "single",
      handler: () => ({ result: replacement }),
    });

    const runner = createHookRunner(registry);
    const result = runner.runToolResultBeforeModel(stubEvent, stubCtx);

    expect(result).toEqual({ result: replacement });
  });

  it("chains replacements across multiple hooks in priority order", () => {
    addHook({
      pluginId: "high",
      priority: 10,
      handler: (event) => ({
        result: createToolResultMessage(`${getToolResultText(event.result)} -> high`),
      }),
    });
    addHook({
      pluginId: "low",
      priority: 5,
      handler: (event) => ({
        result: createToolResultMessage(`${getToolResultText(event.result)} -> low`),
      }),
    });

    const runner = createHookRunner(registry);
    const result = runner.runToolResultBeforeModel(stubEvent, stubCtx);

    expect(getToolResultText(result?.result ?? stubEvent.result)).toBe("original -> high -> low");
  });

  it("treats empty handler returns as no-op", () => {
    addHook({
      pluginId: "noop",
      handler: () => ({}),
    });

    const runner = createHookRunner(registry);
    const result = runner.runToolResultBeforeModel(stubEvent, stubCtx);

    expect(result).toEqual({ result: stubEvent.result });
  });

  it("preserves in-place mutations when a handler returns void", () => {
    const event: PluginHookToolResultBeforeModelEvent = {
      ...stubEvent,
      result: createToolResultMessage("original"),
    };
    addHook({
      pluginId: "mutate-in-place",
      handler: (hookEvent) => {
        const result = hookEvent.result as AgentMessage & {
          content: Array<{ type: string; text: string }>;
        };
        result.content = [{ type: "text", text: "mutated in place" }];
      },
    });

    const runner = createHookRunner(registry);
    const result = runner.runToolResultBeforeModel(event, stubCtx);

    expect(getToolResultText(result?.result ?? event.result)).toBe("mutated in place");
    expect(getToolResultText(event.result)).toBe("original");
  });

  it("preserves registration order for same-priority hooks", () => {
    const first = vi.fn(
      (event: PluginHookToolResultBeforeModelEvent) =>
        ({
          result: createToolResultMessage(`${getToolResultText(event.result)} -> first`),
        }) satisfies PluginHookToolResultBeforeModelResult,
    );
    const second = vi.fn(
      (event: PluginHookToolResultBeforeModelEvent) =>
        ({
          result: createToolResultMessage(`${getToolResultText(event.result)} -> second`),
        }) satisfies PluginHookToolResultBeforeModelResult,
    );

    addHook({
      pluginId: "first",
      priority: 10,
      handler: first,
    });
    addHook({
      pluginId: "second",
      priority: 10,
      handler: second,
    });

    const runner = createHookRunner(registry);
    const result = runner.runToolResultBeforeModel(stubEvent, stubCtx);

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(getToolResultText(result?.result ?? stubEvent.result)).toBe(
      "original -> first -> second",
    );
  });
});
