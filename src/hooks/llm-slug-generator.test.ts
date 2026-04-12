import { beforeEach, describe, expect, it, vi } from "vitest";

// Mock the heavy dependencies so we only test timeout resolution
vi.mock("../agents/agent-scope.js", () => ({
  resolveDefaultAgentId: () => "main",
  resolveAgentWorkspaceDir: () => "/tmp/test-workspace",
  resolveAgentDir: () => "/tmp/test-agent",
  resolveAgentEffectiveModelPrimary: () => "anthropic/claude-sonnet-4-6",
}));

vi.mock("../agents/model-selection.js", () => ({
  parseModelRef: (_ref: string) => ({ provider: "anthropic", model: "claude-sonnet-4-6" }),
}));

const runEmbeddedPiAgentMock = vi.fn();
vi.mock("../agents/pi-embedded.js", () => ({
  runEmbeddedPiAgent: (...args: unknown[]) => runEmbeddedPiAgentMock(...args),
}));

vi.mock("node:fs/promises", () => ({
  default: {
    mkdtemp: async () => "/tmp/openclaw-slug-test",
    rm: async () => {},
  },
}));

const { generateSlugViaLLM } = await import("./llm-slug-generator.js");

describe("llm-slug-generator timeout", () => {
  beforeEach(() => {
    runEmbeddedPiAgentMock.mockClear();
  });

  it("uses 15s default timeout when no config is set", async () => {
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [{ text: "test-slug" }] });

    await generateSlugViaLLM({
      sessionContent: "Hello world",
      cfg: {} as any,
    });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 15_000 }),
    );
  });

  it("reads timeoutSeconds from agents.defaults.slugGenerator config", async () => {
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [{ text: "test-slug" }] });

    await generateSlugViaLLM({
      sessionContent: "Hello world",
      cfg: {
        agents: {
          defaults: {
            slugGenerator: { timeoutSeconds: 120 },
          },
        },
      } as any,
    });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 120_000 }),
    );
  });

  it("falls back to default when slugGenerator is present but timeoutSeconds is not", async () => {
    runEmbeddedPiAgentMock.mockResolvedValue({ payloads: [{ text: "test-slug" }] });

    await generateSlugViaLLM({
      sessionContent: "Hello world",
      cfg: {
        agents: {
          defaults: {
            slugGenerator: {},
          },
        },
      } as any,
    });

    expect(runEmbeddedPiAgentMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 15_000 }),
    );
  });
});
