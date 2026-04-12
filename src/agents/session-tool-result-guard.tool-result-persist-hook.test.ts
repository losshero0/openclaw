import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { ExtensionAPI, ToolResultEvent } from "@mariozechner/pi-coding-agent";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { describe, expect, it, afterEach, vi } from "vitest";
import {
  getGlobalHookRunner,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { loadOpenClawPlugins } from "../plugins/loader.js";
import { buildEmbeddedExtensionFactories } from "./pi-embedded-runner/extensions.js";
import { installToolResultContextGuard } from "./pi-embedded-runner/tool-result-context-guard.js";
import { guardSessionManager } from "./session-tool-result-guard-wrapper.js";

const EMPTY_PLUGIN_SCHEMA = { type: "object", additionalProperties: false, properties: {} };
const originalBundledPluginsDir = process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
type ToolResultPatch = {
  content?: ToolResultEvent["content"];
  details?: unknown;
};

function writeTempPlugin(params: { dir: string; id: string; body: string }): string {
  const pluginDir = path.join(params.dir, params.id);
  fs.mkdirSync(pluginDir, { recursive: true });
  const file = path.join(pluginDir, `${params.id}.mjs`);
  fs.writeFileSync(file, params.body, "utf-8");
  fs.writeFileSync(
    path.join(pluginDir, "openclaw.plugin.json"),
    JSON.stringify(
      {
        id: params.id,
        configSchema: EMPTY_PLUGIN_SCHEMA,
      },
      null,
      2,
    ),
    "utf-8",
  );
  return file;
}

function appendToolCall(sm: ReturnType<typeof SessionManager.inMemory>) {
  const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
  appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
  } as AgentMessage);
}

function createToolResult(text = "ok"): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: "call_1",
    toolName: "read",
    isError: false,
    content: [{ type: "text", text }],
    details: { big: "x".repeat(10_000) },
  } as AgentMessage;
}

function appendToolResult(
  sm: ReturnType<typeof SessionManager.inMemory>,
  message: AgentMessage = createToolResult(),
) {
  const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
  appendMessage({
    ...(message as unknown as Record<string, unknown>),
  } as unknown as AgentMessage);
}

function appendToolCallAndResult(sm: ReturnType<typeof SessionManager.inMemory>) {
  appendToolCall(sm);
  appendToolResult(sm);
}

function getPersistedToolResult(sm: ReturnType<typeof SessionManager.inMemory>) {
  const messages = getPersistedMessages(sm);
  return messages.find((m) => (m as any).role === "toolResult") as any;
}

function getPersistedMessages(sm: ReturnType<typeof SessionManager.inMemory>) {
  const messages = sm
    .getEntries()
    .filter((e) => e.type === "message")
    .map((e) => (e as { message: AgentMessage }).message);

  return messages;
}

function getToolResultText(message: AgentMessage | undefined): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const block = content.find(
    (entry) => entry && typeof entry === "object" && (entry as { type?: unknown }).type === "text",
  ) as { text?: string } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

function normalizeToolResultEventContent(content: unknown): ToolResultEvent["content"] {
  if (Array.isArray(content)) {
    return content as ToolResultEvent["content"];
  }
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return [];
}

function toToolResultEvent(message: AgentMessage): ToolResultEvent {
  const record = message as unknown as Record<string, unknown>;
  return {
    type: "tool_result",
    toolName: typeof record.toolName === "string" ? record.toolName : "read",
    toolCallId: typeof record.toolCallId === "string" ? record.toolCallId : "call_1",
    input: { path: "README.md" },
    content: normalizeToolResultEventContent(record.content),
    details: record.details,
    isError: record.isError === true,
  } as ToolResultEvent;
}

function applyToolResultPatch(
  message: AgentMessage,
  patch: ToolResultPatch | undefined,
): AgentMessage {
  if (!patch) {
    return message;
  }
  return {
    ...(message as unknown as Record<string, unknown>),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(patch.details !== undefined ? { details: patch.details } : {}),
  } as unknown as AgentMessage;
}

function canonicalizeToolResultThroughBridge(message: AgentMessage): AgentMessage {
  const hookRunner = getGlobalHookRunner();
  const factories = buildEmbeddedExtensionFactories({
    cfg: undefined,
    sessionManager: {} as SessionManager,
    provider: "openai",
    modelId: "gpt-5.4",
    model: undefined,
    hookRunner: hookRunner ?? undefined,
    agentId: "main",
    sessionKey: "main",
    sessionId: "session-1",
    runId: "run-1",
  });
  if (factories.length === 0) {
    return message;
  }

  let currentMessage = message;
  for (const factory of factories) {
    const on = vi.fn();
    void factory({
      on,
    } as unknown as ExtensionAPI);
    const toolResultHandler = on.mock.calls.find(
      ([eventName]) => eventName === "tool_result",
    )?.[1] as ((event: ToolResultEvent) => ToolResultPatch | undefined) | undefined;
    const patch = toolResultHandler?.(toToolResultEvent(currentMessage));
    currentMessage = applyToolResultPatch(currentMessage, patch);
  }

  return currentMessage;
}

async function serializeFutureTurnModelContext(messages: AgentMessage[]): Promise<string> {
  const agent: {
    transformContext?: (
      messages: AgentMessage[],
      signal: AbortSignal,
    ) => AgentMessage[] | Promise<AgentMessage[]>;
  } = {};
  installToolResultContextGuard({
    agent,
    contextWindowTokens: 100_000,
  });
  const transformed = await agent.transformContext?.(messages, new AbortController().signal);
  return JSON.stringify(transformed);
}

afterEach(() => {
  resetGlobalHookRunner();
  if (originalBundledPluginsDir === undefined) {
    delete process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  } else {
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = originalBundledPluginsDir;
  }
});

describe("tool_result_persist hook", () => {
  it("does not modify persisted toolResult messages when no hook is registered", () => {
    const sm = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "main",
    });
    appendToolCallAndResult(sm);
    const toolResult = getPersistedToolResult(sm);
    expect(toolResult).toBeTruthy();
    expect(toolResult.details).toBeTruthy();
  });

  it("loads tool_result_persist hooks without breaking persistence", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-toolpersist-"));
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";

    const pluginA = writeTempPlugin({
      dir: tmp,
      id: "persist-a",
      body: `export default { id: "persist-a", register(api) {
  api.on("tool_result_persist", (event, ctx) => {
    const msg = event.message;
    // Example: remove large diagnostic payloads before persistence.
    const { details: _details, ...rest } = msg;
    return { message: { ...rest, persistOrder: ["a"], agentSeen: ctx.agentId ?? null } };
  }, { priority: 10 });
} };`,
    });

    const pluginB = writeTempPlugin({
      dir: tmp,
      id: "persist-b",
      body: `export default { id: "persist-b", register(api) {
  api.on("tool_result_persist", (event) => {
    const prior = (event.message && event.message.persistOrder) ? event.message.persistOrder : [];
    return { message: { ...event.message, persistOrder: [...prior, "b"] } };
  }, { priority: 5 });
} };`,
    });

    const registry = loadOpenClawPlugins({
      cache: false,
      workspaceDir: tmp,
      config: {
        plugins: {
          load: { paths: [pluginA, pluginB] },
          allow: ["persist-a", "persist-b"],
        },
      },
    });
    initializeGlobalHookRunner(registry);

    const sm = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "main",
    });

    appendToolCallAndResult(sm);
    const toolResult = getPersistedToolResult(sm);
    expect(toolResult).toBeTruthy();

    // Hook registration should preserve a valid toolResult message shape.
    expect(toolResult.role).toBe("toolResult");
    expect(toolResult.toolCallId).toBe("call_1");
    expect(Array.isArray(toolResult.content)).toBe(true);
  });

  it("persists the canonical tool result by default when no persist hook rewrites it", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-toolpersist-canonical-"));
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";

    const plugin = writeTempPlugin({
      dir: tmp,
      id: "canonical-only",
      body: `export default { id: "canonical-only", register(api) {
  api.on("tool_result_before_model", (event) => ({
    result: {
      ...event.result,
      content: [{ type: "text", text: "canonical text" }],
      details: null,
    },
  }), { priority: 10 });
} };`,
    });

    const registry = loadOpenClawPlugins({
      cache: false,
      workspaceDir: tmp,
      config: {
        plugins: {
          load: { paths: [plugin] },
          allow: ["canonical-only"],
        },
      },
    });
    initializeGlobalHookRunner(registry);

    const sm = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "main",
    });
    const canonical = canonicalizeToolResultThroughBridge(createToolResult("raw text"));
    appendToolCall(sm);
    appendToolResult(sm, canonical);

    const persisted = getPersistedToolResult(sm) as AgentMessage;
    expect(getToolResultText(canonical)).toBe("canonical text");
    expect(getToolResultText(persisted)).toBe("canonical text");
    expect((persisted as { details?: unknown }).details).toEqual({});
  });

  it("allows tool_result_persist to rewrite persistence after canonicalization", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-toolpersist-diverge-"));
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";

    const plugin = writeTempPlugin({
      dir: tmp,
      id: "persist-and-model",
      body: `export default { id: "persist-and-model", register(api) {
  api.on("tool_result_before_model", (event) => ({
    result: {
      ...event.result,
      content: [{ type: "text", text: "canonical text" }],
      details: null,
    },
  }), { priority: 10 });
  api.on("tool_result_persist", (event) => ({
    message: {
      ...event.message,
      content: [{ type: "text", text: "persisted text" }],
    },
  }), { priority: 10 });
} };`,
    });

    const registry = loadOpenClawPlugins({
      cache: false,
      workspaceDir: tmp,
      config: {
        plugins: {
          load: { paths: [plugin] },
          allow: ["persist-and-model"],
        },
      },
    });
    initializeGlobalHookRunner(registry);

    const sm = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "main",
    });
    const canonical = canonicalizeToolResultThroughBridge(createToolResult("raw text"));
    appendToolCall(sm);
    appendToolResult(sm, canonical);

    const persisted = getPersistedToolResult(sm) as AgentMessage;
    expect(getToolResultText(canonical)).toBe("canonical text");
    expect(getToolResultText(persisted)).toBe("persisted text");
    expect(getToolResultText(getPersistedMessages(sm).find((m) => m.role === "toolResult"))).toBe(
      "persisted text",
    );
  });

  it("keeps future-turn request context stable when deterministic canonicalization drops raw output", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-toolpersist-stable-"));
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";

    const plugin = writeTempPlugin({
      dir: tmp,
      id: "canonical-stable",
      body: `export default { id: "canonical-stable", register(api) {
  api.on("tool_result_before_model", (event) => ({
    result: {
      ...event.result,
      content: [{
        type: "text",
        text: "summary: read output stored out-of-band\\nrawRef: plugin://raw/read/call_1",
      }],
      details: {
        summary: "read output stored out-of-band",
        rawRef: "plugin://raw/read/call_1",
      },
    },
  }), { priority: 10 });
} };`,
    });

    const registry = loadOpenClawPlugins({
      cache: false,
      workspaceDir: tmp,
      config: {
        plugins: {
          load: { paths: [plugin] },
          allow: ["canonical-stable"],
        },
      },
    });
    initializeGlobalHookRunner(registry);

    const buildFutureTurnBytes = async (rawMarker: string) => {
      const sm = guardSessionManager(SessionManager.inMemory(), {
        agentId: "main",
        sessionKey: "main",
      });
      const raw = {
        ...(createToolResult(`volatile ${rawMarker} ${"x".repeat(20_000)}`) as unknown as Record<
          string,
          unknown
        >),
        details: {
          rawMarker,
          output: `${rawMarker} ${"y".repeat(20_000)}`,
        },
      } as unknown as AgentMessage;
      const canonical = canonicalizeToolResultThroughBridge(raw);
      appendToolCall(sm);
      appendToolResult(sm, canonical);
      return await serializeFutureTurnModelContext(getPersistedMessages(sm));
    };

    const first = await buildFutureTurnBytes("RAW_A");
    const second = await buildFutureTurnBytes("RAW_B");

    expect(first).toBe(second);
    expect(first).toContain("summary: read output stored out-of-band");
    expect(first).toContain("plugin://raw/read/call_1");
    expect(first).not.toContain("RAW_A");
    expect(first).not.toContain("RAW_B");
    expect(second).not.toContain("RAW_A");
    expect(second).not.toContain("RAW_B");
  });
});

describe("before_message_write hook", () => {
  it("continues persistence when a before_message_write hook throws", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-before-write-"));
    process.env.OPENCLAW_BUNDLED_PLUGINS_DIR = "/nonexistent/bundled/plugins";

    const plugin = writeTempPlugin({
      dir: tmp,
      id: "before-write-throws",
      body: `export default { id: "before-write-throws", register(api) {
  api.on("before_message_write", () => {
    throw new Error("boom");
  }, { priority: 10 });
} };`,
    });

    const registry = loadOpenClawPlugins({
      cache: false,
      workspaceDir: tmp,
      config: {
        plugins: {
          load: { paths: [plugin] },
          allow: ["before-write-throws"],
        },
      },
    });
    initializeGlobalHookRunner(registry);

    const sm = guardSessionManager(SessionManager.inMemory(), {
      agentId: "main",
      sessionKey: "main",
    });
    const appendMessage = sm.appendMessage.bind(sm) as unknown as (message: AgentMessage) => void;
    appendMessage({
      role: "user",
      content: "hello",
      timestamp: Date.now(),
    } as AgentMessage);

    const messages = sm
      .getEntries()
      .filter((e) => e.type === "message")
      .map((e) => (e as { message: AgentMessage }).message);

    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
  });
});
