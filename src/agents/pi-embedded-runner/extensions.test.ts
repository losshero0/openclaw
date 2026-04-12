import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { Api, Model } from "@mariozechner/pi-ai";
import type { ExtensionAPI, SessionManager, ToolResultEvent } from "@mariozechner/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { getCompactionSafeguardRuntime } from "../pi-hooks/compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "../pi-hooks/compaction-safeguard.js";
import contextPruningExtension from "../pi-hooks/context-pruning.js";
import { buildEmbeddedExtensionFactories, buildEmbeddedExtensionsOverride } from "./extensions.js";

vi.mock("../../plugins/provider-runtime.js", () => ({
  resolveProviderCacheTtlEligibility: () => undefined,
  resolveProviderRuntimePlugin: () => undefined,
}));

type ToolResultHandler = (event: ToolResultEvent) => unknown;
type ToolResultBridgeHookRunner = NonNullable<
  Parameters<typeof buildEmbeddedExtensionFactories>[0]["hookRunner"]
>;

function buildSafeguardFactories(cfg: OpenClawConfig) {
  const sessionManager = {} as SessionManager;
  const model = {
    id: "claude-sonnet-4-20250514",
    contextWindow: 200_000,
  } as Model<Api>;

  const factories = buildEmbeddedExtensionFactories({
    cfg,
    sessionManager,
    provider: "anthropic",
    modelId: "claude-sonnet-4-20250514",
    model,
  });

  return { factories, sessionManager };
}

function createToolResultBridgeHandlers(params: {
  hookRunner: ToolResultBridgeHookRunner;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
}): [ToolResultHandler, ToolResultHandler] {
  const factories = buildEmbeddedExtensionFactories({
    cfg: undefined,
    sessionManager: {} as SessionManager,
    provider: "openai",
    modelId: "gpt-5.4",
    model: undefined,
    hookRunner: params.hookRunner,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    runId: params.runId,
  });
  expect(factories).toHaveLength(2);

  const handlers: ToolResultHandler[] = [];
  for (const factory of factories) {
    expect(factory).toBeTypeOf("function");
    const on = vi.fn();
    const api = {
      on,
    } as unknown as ExtensionAPI;
    void factory?.(api);

    const toolResultHandler = on.mock.calls.find(
      ([eventName]) => eventName === "tool_result",
    )?.[1] as ToolResultHandler | undefined;
    expect(toolResultHandler).toBeTypeOf("function");
    handlers.push(toolResultHandler as ToolResultHandler);
  }

  expect(handlers).toHaveLength(2);
  return handlers as [ToolResultHandler, ToolResultHandler];
}

function runToolResultHandlers(
  event: ToolResultEvent,
  handlers: ToolResultHandler[],
): ToolResultEvent {
  const currentEvent = {
    ...event,
    content: Array.isArray(event.content) ? [...event.content] : event.content,
  } as ToolResultEvent;

  for (const handler of handlers) {
    const patch = handler(currentEvent) as
      | { content?: ToolResultEvent["content"]; details?: unknown; isError?: boolean }
      | undefined;
    if (!patch) {
      continue;
    }
    if (patch.content !== undefined) {
      currentEvent.content = patch.content;
    }
    if (patch.details !== undefined) {
      currentEvent.details = patch.details;
    }
    if (patch.isError !== undefined) {
      currentEvent.isError = patch.isError;
    }
  }

  return currentEvent;
}

function createToolResultEvent(overrides: Partial<ToolResultEvent> = {}): ToolResultEvent {
  return {
    type: "tool_result",
    toolName: "read",
    toolCallId: "call_1",
    input: { path: "README.md" },
    content: [{ type: "text", text: "raw text" }],
    details: { big: "x".repeat(100) },
    isError: false,
    ...overrides,
  } as ToolResultEvent;
}

function expectSafeguardRuntime(
  cfg: OpenClawConfig,
  expectedRuntime: { qualityGuardEnabled: boolean; qualityGuardMaxRetries?: number },
) {
  const { factories, sessionManager } = buildSafeguardFactories(cfg);

  expect(factories).toContain(compactionSafeguardExtension);
  expect(getCompactionSafeguardRuntime(sessionManager)).toMatchObject(expectedRuntime);
}

describe("buildEmbeddedExtensionFactories", () => {
  it("does not opt safeguard mode into quality-guard retries", () => {
    const cfg = {
      agents: {
        defaults: {
          compaction: {
            mode: "safeguard",
          },
        },
      },
    } as OpenClawConfig;
    expectSafeguardRuntime(cfg, {
      qualityGuardEnabled: false,
    });
  });

  it("wires explicit safeguard quality-guard runtime flags", () => {
    const cfg = {
      agents: {
        defaults: {
          compaction: {
            mode: "safeguard",
            qualityGuard: {
              enabled: true,
              maxRetries: 2,
            },
          },
        },
      },
    } as OpenClawConfig;
    expectSafeguardRuntime(cfg, {
      qualityGuardEnabled: true,
      qualityGuardMaxRetries: 2,
    });
  });

  it("enables cache-ttl pruning for custom anthropic-messages providers", () => {
    const factories = buildEmbeddedExtensionFactories({
      cfg: {
        agents: {
          defaults: {
            contextPruning: {
              mode: "cache-ttl",
            },
          },
        },
      } as OpenClawConfig,
      sessionManager: {} as SessionManager,
      provider: "litellm",
      modelId: "claude-sonnet-4-6",
      model: { api: "anthropic-messages", contextWindow: 200_000 } as Model<Api>,
    });

    expect(factories).toContain(contextPruningExtension);
  });

  it("omits the canonical tool-result bridge when no hook is registered", () => {
    const factories = buildEmbeddedExtensionFactories({
      cfg: undefined,
      sessionManager: {} as SessionManager,
      provider: "openai",
      modelId: "gpt-5.4",
      model: undefined,
      hookRunner: {
        hasHooks: () => false,
        runToolResultBeforeModel: () => undefined,
      },
    });

    expect(factories).toEqual([]);
  });

  it("does not add an extensions override when the canonical bridge is absent", () => {
    const override = buildEmbeddedExtensionsOverride({
      hasToolResultBeforeModelBridge: false,
    });

    expect(override).toBeUndefined();
  });

  it("prioritizes the canonical tool-result bridge ahead of loaded extensions", () => {
    const override = buildEmbeddedExtensionsOverride({
      hasToolResultBeforeModelBridge: true,
    });

    const base = {
      extensions: [
        { path: "/tmp/ext-a", handlers: new Map(), tools: new Map(), commands: new Map() },
        { path: "<inline:1>", handlers: new Map(), tools: new Map(), commands: new Map() },
        { path: "<inline:2>", handlers: new Map(), tools: new Map(), commands: new Map() },
        { path: "<inline:3>", handlers: new Map(), tools: new Map(), commands: new Map() },
      ],
      runtime: {} as never,
      errors: [],
    } as never;

    const reordered = override?.(base);

    expect(reordered?.extensions.map((extension: { path: string }) => extension.path)).toEqual([
      "<inline:1>",
      "/tmp/ext-a",
      "<inline:2>",
      "<inline:3>",
    ]);
  });

  it("registers a tool_result bridge that canonicalizes same-turn results", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(() => ({
        result: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "read",
          content: [{ type: "text", text: "canonical text" }],
          isError: false,
          timestamp: 1,
        } as AgentMessage,
      })),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
      agentId: "main",
      sessionKey: "session-1",
      sessionId: "session-1-id",
      runId: "run-1",
    });
    const event = createToolResultEvent();
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(hookRunner.runToolResultBeforeModel).toHaveBeenCalledWith(
      {
        toolName: "read",
        toolCallId: "call_1",
        result: expect.objectContaining({
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "read",
          timestamp: expect.any(Number),
        }),
      },
      {
        agentId: "main",
        sessionKey: "session-1",
        sessionId: "session-1-id",
        runId: "run-1",
        toolName: "read",
        toolCallId: "call_1",
      },
    );
    expect(patch).toEqual({
      content: [{ type: "text", text: "canonical text" }],
      details: {},
    });
  });

  it("does not emit a tool_result patch for no-op canonical hooks", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(() => undefined),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });
    const event = createToolResultEvent({
      details: undefined,
    });
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toBeUndefined();
  });

  it("does not rewrite original null details for no-op canonical results", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn((event: { result: AgentMessage }) => ({
        result: event.result,
      })),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });

    const event = createToolResultEvent({
      details: null,
    });
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toBeUndefined();
  });

  it("preserves same-object replacements from canonical hooks", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn((event: { result: AgentMessage }) => {
        (event.result as { content: ToolResultEvent["content"]; details?: unknown }).content = [
          { type: "text", text: "canonical in-place text" },
        ];
        (event.result as { details?: unknown }).details = { summary: "in-place" };
        return { result: event.result };
      }),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });

    const event = createToolResultEvent();
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toEqual({
      content: [{ type: "text", text: "canonical in-place text" }],
      details: { summary: "in-place" },
    });
  });

  it("detects nested in-place canonical mutations", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn((event: { result: AgentMessage }) => {
        const result = event.result as {
          content: Array<{ type: string; text: string }>;
          details?: { big?: string; summary?: string };
        };
        const [firstContent] = result.content;
        expect(firstContent).toBeDefined();
        if (firstContent) {
          firstContent.text = "canonical nested text";
        }
        result.details = result.details ?? {};
        result.details.big = "trimmed";
        result.details.summary = "nested";
        return { result: event.result };
      }),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });

    const event = createToolResultEvent();
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toEqual({
      content: [{ type: "text", text: "canonical nested text" }],
      details: { big: "trimmed", summary: "nested" },
    });
  });

  it("normalizes string content returned by canonical hooks", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(() => ({
        // Deliberately malformed plugin output: the bridge normalizes legacy
        // string content defensively, but the public hook type remains AgentMessage.
        result: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "read",
          content: "canonical string",
          isError: false,
          timestamp: 1,
        } as unknown as AgentMessage,
      })),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });

    const event = createToolResultEvent({
      details: undefined,
    });
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toEqual({
      content: [{ type: "text", text: "canonical string" }],
    });
  });

  it("clears details with a non-null replacement when canonical hooks return details null", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(() => ({
        result: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "read",
          content: [{ type: "text", text: "canonical text" }],
          details: null,
          isError: false,
          timestamp: 1,
        } as AgentMessage,
      })),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });

    const event = createToolResultEvent();
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toEqual({
      content: [{ type: "text", text: "canonical text" }],
      details: {},
    });
  });

  it("replaces details when canonical hooks return compact details", () => {
    const compactDetails = { summary: "compact", rawRef: "plugin://raw/call_1" };
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(() => ({
        result: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "read",
          content: [{ type: "text", text: "canonical text" }],
          details: compactDetails,
          isError: false,
          timestamp: 1,
        } as AgentMessage,
      })),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });

    const event = createToolResultEvent();
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toEqual({
      content: [{ type: "text", text: "canonical text" }],
      details: compactDetails,
    });
  });

  it("projects canonical replacements to content and details only", () => {
    const compactDetails = { summary: "compact", rawRef: "plugin://raw/call_1" };
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(() => ({
        result: {
          role: "toolResult",
          toolCallId: "retargeted_call",
          toolName: "retargeted_tool",
          content: [{ type: "text", text: "canonical text" }],
          details: compactDetails,
          isError: true,
          timestamp: 2,
        } as AgentMessage,
      })),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });

    const event = createToolResultEvent();
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toEqual({
      content: [{ type: "text", text: "canonical text" }],
      details: compactDetails,
    });
    expect(patch).not.toHaveProperty("toolCallId");
    expect(patch).not.toHaveProperty("toolName");
    expect(patch).not.toHaveProperty("isError");
    expect(patch).not.toHaveProperty("timestamp");
  });

  it("ignores errored tool results at the canonicalization seam", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(),
    };
    const [captureToolResultHandler, applyToolResultHandler] = createToolResultBridgeHandlers({
      hookRunner,
    });
    const event = createToolResultEvent({
      details: { error: "boom" },
      isError: true,
    });
    expect(captureToolResultHandler(event)).toBeUndefined();
    const patch = applyToolResultHandler(event);

    expect(patch).toBeUndefined();
    expect(hookRunner.runToolResultBeforeModel).not.toHaveBeenCalled();
  });

  it("reapplies canonical content after later tool_result extensions overwrite it", () => {
    const hookRunner = {
      hasHooks: (hookName: string) => hookName === "tool_result_before_model",
      runToolResultBeforeModel: vi.fn(() => ({
        result: {
          role: "toolResult",
          toolCallId: "call_1",
          toolName: "read",
          content: [{ type: "text", text: "canonical text" }],
          details: { summary: "canonical" },
          isError: false,
          timestamp: 1,
        } as AgentMessage,
      })),
    };
    const bridgeHandlers = createToolResultBridgeHandlers({
      hookRunner,
    });
    const ordinaryHandler: ToolResultHandler = () => ({
      content: [{ type: "text", text: "late overwrite" }],
      details: { summary: "late overwrite" },
    });

    const finalEvent = runToolResultHandlers(createToolResultEvent(), [
      bridgeHandlers[0],
      ordinaryHandler,
      bridgeHandlers[1],
    ]);

    expect(finalEvent.content).toEqual([{ type: "text", text: "canonical text" }]);
    expect(finalEvent.details).toEqual({ summary: "canonical" });
  });
});
