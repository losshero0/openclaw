import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionFactory,
  LoadExtensionsResult,
  SessionManager,
  ToolResultEvent,
} from "@mariozechner/pi-coding-agent";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginHookToolResultBeforeModelContext } from "../../plugins/hook-types.js";
import type { HookRunner } from "../../plugins/hooks.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { resolveContextWindowInfo } from "../context-window-guard.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { setCompactionSafeguardRuntime } from "../pi-hooks/compaction-safeguard-runtime.js";
import compactionSafeguardExtension from "../pi-hooks/compaction-safeguard.js";
import contextPruningExtension from "../pi-hooks/context-pruning.js";
import { setContextPruningRuntime } from "../pi-hooks/context-pruning/runtime.js";
import { computeEffectiveSettings } from "../pi-hooks/context-pruning/settings.js";
import { makeToolPrunablePredicate } from "../pi-hooks/context-pruning/tools.js";
import { ensurePiCompactionReserveTokens } from "../pi-settings.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import { isCacheTtlEligibleProvider, readLastCacheTtlTimestamp } from "./cache-ttl.js";

type ToolResultBeforeModelHookRunner = Pick<HookRunner, "hasHooks" | "runToolResultBeforeModel">;
// ResourceLoader assigns inline extension paths in factory order (`<inline:1>`,
// `<inline:2>`, ...). We always register the raw-capture bridge first.
const TOOL_RESULT_BEFORE_MODEL_CAPTURE_INLINE_PATH = "<inline:1>";

type ToolResultEventPatch = {
  content?: ToolResultEvent["content"];
  details?: unknown;
};

function cloneToolResultValue<T>(value: T): T {
  if (value == null || typeof value !== "object") {
    return value;
  }
  if (typeof structuredClone === "function") {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

function toToolResultHookMessage(event: ToolResultEvent): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    content: cloneToolResultValue(event.content),
    details: cloneToolResultValue(event.details),
    isError: event.isError,
    timestamp: Date.now(),
  } as AgentMessage;
}

function normalizeToolResultContent(content: unknown): ToolResultEventPatch["content"] | undefined {
  if (Array.isArray(content)) {
    return content as ToolResultEventPatch["content"];
  }
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return undefined;
}

function toToolResultEventPatch(params: {
  originalContent: ToolResultEvent["content"];
  originalDetails: unknown;
  result: AgentMessage;
}): ToolResultEventPatch | undefined {
  const { originalContent, originalDetails, result } = params;
  const resultRecord = result as unknown as Record<string, unknown>;
  const patch: ToolResultEventPatch = {};
  let changed = false;

  // The lower-level tool_result seam only accepts content/details patches.
  // Tool identity remains the original event metadata for same-turn ordering.
  const content = normalizeToolResultContent(resultRecord.content);
  if (content !== undefined && !isDeepStrictEqual(content, originalContent)) {
    patch.content = content;
    changed = true;
  }

  // The downstream merge treats null/undefined as "no change", so clear raw
  // details with a non-null empty object only when we need to remove an
  // existing non-null payload.
  const hasDetails = Object.prototype.hasOwnProperty.call(resultRecord, "details");
  if (hasDetails) {
    if (resultRecord.details == null) {
      if (originalDetails != null) {
        patch.details = {};
        changed = true;
      }
    } else if (!isDeepStrictEqual(resultRecord.details, originalDetails)) {
      patch.details = resultRecord.details;
      changed = true;
    }
  } else if (originalDetails != null) {
    patch.details = {};
    changed = true;
  }

  return changed ? patch : undefined;
}

function buildToolResultBeforeModelFactories(params: {
  hookRunner?: ToolResultBeforeModelHookRunner;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
}): ExtensionFactory[] {
  if (!params.hookRunner?.hasHooks("tool_result_before_model")) {
    return [];
  }

  const hookContext: PluginHookToolResultBeforeModelContext = {
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    runId: params.runId,
  };
  const canonicalResults = new Map<string, AgentMessage>();

  const captureFactory: ExtensionFactory = (api: ExtensionAPI) => {
    api.on("tool_result", (event) => {
      canonicalResults.delete(event.toolCallId);
      if (event.isError) {
        return undefined;
      }

      const rawResult = toToolResultHookMessage(event);
      const result = params.hookRunner?.runToolResultBeforeModel(
        {
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          result: rawResult,
        },
        {
          ...hookContext,
          toolName: event.toolName,
          toolCallId: event.toolCallId,
        },
      )?.result;

      if (!result) {
        return undefined;
      }

      canonicalResults.set(event.toolCallId, result);
      return undefined;
    });
  };

  const applyFactory: ExtensionFactory = (api: ExtensionAPI) => {
    api.on("tool_result", (event) => {
      const result = canonicalResults.get(event.toolCallId);
      canonicalResults.delete(event.toolCallId);
      if (!result) {
        return undefined;
      }

      return toToolResultEventPatch({
        originalContent: event.content,
        originalDetails: event.details,
        result,
      });
    });
  };

  return [captureFactory, applyFactory];
}

export function buildEmbeddedExtensionsOverride(params: {
  hasToolResultBeforeModelBridge: boolean;
}): ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined {
  if (!params.hasToolResultBeforeModelBridge) {
    return undefined;
  }

  return (base: LoadExtensionsResult) => {
    const bridgeIndex = base.extensions.findIndex(
      (extension) => extension.path === TOOL_RESULT_BEFORE_MODEL_CAPTURE_INLINE_PATH,
    );
    if (bridgeIndex <= 0) {
      return base;
    }

    const reorderedExtensions = [...base.extensions];
    const [bridgeExtension] = reorderedExtensions.splice(bridgeIndex, 1);
    if (!bridgeExtension) {
      return base;
    }

    reorderedExtensions.unshift(bridgeExtension);
    return {
      ...base,
      extensions: reorderedExtensions,
    };
  };
}

function resolveContextWindowTokens(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  modelId: string;
  model: ProviderRuntimeModel | undefined;
}): number {
  return resolveContextWindowInfo({
    cfg: params.cfg,
    provider: params.provider,
    modelId: params.modelId,
    modelContextTokens: params.model?.contextTokens,
    modelContextWindow: params.model?.contextWindow,
    defaultTokens: DEFAULT_CONTEXT_TOKENS,
  }).tokens;
}

function buildContextPruningFactory(params: {
  cfg: OpenClawConfig | undefined;
  sessionManager: SessionManager;
  provider: string;
  modelId: string;
  model: ProviderRuntimeModel | undefined;
}): ExtensionFactory | undefined {
  const raw = params.cfg?.agents?.defaults?.contextPruning;
  if (raw?.mode !== "cache-ttl") {
    return undefined;
  }
  if (!isCacheTtlEligibleProvider(params.provider, params.modelId, params.model?.api)) {
    return undefined;
  }

  const settings = computeEffectiveSettings(raw);
  if (!settings) {
    return undefined;
  }
  const transcriptPolicy = resolveTranscriptPolicy({
    modelApi: params.model?.api,
    provider: params.provider,
    modelId: params.modelId,
  });

  setContextPruningRuntime(params.sessionManager, {
    settings,
    contextWindowTokens: resolveContextWindowTokens(params),
    isToolPrunable: makeToolPrunablePredicate(settings.tools),
    dropThinkingBlocks: transcriptPolicy.dropThinkingBlocks,
    lastCacheTouchAt: readLastCacheTtlTimestamp(params.sessionManager, {
      provider: params.provider,
      modelId: params.modelId,
    }),
  });

  return contextPruningExtension;
}

function resolveCompactionMode(cfg?: OpenClawConfig): "default" | "safeguard" {
  const compaction = cfg?.agents?.defaults?.compaction;
  // A registered compaction provider requires the safeguard extension path
  if (compaction?.provider) {
    return "safeguard";
  }
  return compaction?.mode === "safeguard" ? "safeguard" : "default";
}

export function buildEmbeddedExtensionFactories(params: {
  cfg: OpenClawConfig | undefined;
  sessionManager: SessionManager;
  provider: string;
  modelId: string;
  model: ProviderRuntimeModel | undefined;
  hookRunner?: ToolResultBeforeModelHookRunner;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
}): ExtensionFactory[] {
  const factories: ExtensionFactory[] = [];
  factories.push(...buildToolResultBeforeModelFactories(params));
  if (resolveCompactionMode(params.cfg) === "safeguard") {
    const compactionCfg = params.cfg?.agents?.defaults?.compaction;
    const qualityGuardCfg = compactionCfg?.qualityGuard;
    const contextWindowInfo = resolveContextWindowInfo({
      cfg: params.cfg,
      provider: params.provider,
      modelId: params.modelId,
      modelContextTokens: params.model?.contextTokens,
      modelContextWindow: params.model?.contextWindow,
      defaultTokens: DEFAULT_CONTEXT_TOKENS,
    });
    setCompactionSafeguardRuntime(params.sessionManager, {
      maxHistoryShare: compactionCfg?.maxHistoryShare,
      contextWindowTokens: contextWindowInfo.tokens,
      identifierPolicy: compactionCfg?.identifierPolicy,
      identifierInstructions: compactionCfg?.identifierInstructions,
      customInstructions: compactionCfg?.customInstructions,
      qualityGuardEnabled: qualityGuardCfg?.enabled ?? false,
      qualityGuardMaxRetries: qualityGuardCfg?.maxRetries,
      model: params.model,
      recentTurnsPreserve: compactionCfg?.recentTurnsPreserve,
      provider: compactionCfg?.provider,
    });
    factories.push(compactionSafeguardExtension);
  }
  const pruningFactory = buildContextPruningFactory(params);
  if (pruningFactory) {
    factories.push(pruningFactory);
  }
  return factories;
}

export { ensurePiCompactionReserveTokens };
