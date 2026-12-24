import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type {
  AcpAdapterExtensionContext,
  AcpAdapterSubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";

// The opt-in raw feed identifies each chunk by the preceding assistant.*_delta task call id.

const COPILOT_META_KEY = "github.com/copilot";
const COPILOT_SESSION_EVENT = "github.com/copilot/sessionEvent";

export const copilotClientCapabilitiesMeta = {
  [COPILOT_META_KEY]: {
    events: [
      "subagent.started",
      "subagent.completed",
      "subagent.failed",
      "assistant.message_delta",
      "assistant.reasoning_delta",
      "session.compaction_complete",
      "assistant.turn_start",
      "assistant.idle",
      "tool.execution_start",
    ],
  },
};

const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);

/** Copilot keeps failing every prompt with these until its process is replaced. */
const COPILOT_LOST_SESSION_MARKERS = [
  "session event delivery failed: session not found: ",
  "session lock unavailable during is_session_generation_current: acquisition timed out",
];

export function isCopilotLostSessionError(error: unknown): boolean {
  if (!isAcpRequestError(error) || error.method !== "session/prompt" || error.code !== -32603) {
    return false;
  }
  // Older Copilot reports the cause in data.details; its native ACP layer (1.0.105) in the message.
  return [error.errorMessage, record(error.data)?.details].some(
    (text) =>
      typeof text === "string" &&
      COPILOT_LOST_SESSION_MARKERS.some((marker) => text.includes(marker)),
  );
}

const CopilotSessionEvent = Schema.Struct({
  sessionId: Schema.String,
  type: Schema.String,
  agentId: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const childSessionId = (taskToolCallId: string) => `copilot-task:${taskToolCallId}`;

// Copilot's tool_call reports MCP calls and glob/grep as kind "read" under a flattened title.
type CopilotToolIdentity =
  | { readonly kind: "mcp"; readonly server: string; readonly tool: string }
  | { readonly kind: "search" };

const COPILOT_SEARCH_TOOLS = new Set(["glob", "grep", "rg"]);

interface CopilotSessionAttribution {
  delta: { readonly kind: string; readonly text: string; readonly task?: string } | undefined;
  readonly taskByAgentId: Map<string, string>;
  readonly toolIdentityByCallId: Map<string, CopilotToolIdentity>;
}

function copilotToolIdentity(data: Record<string, unknown>): CopilotToolIdentity | undefined {
  const server = typeof data.mcpServerName === "string" ? data.mcpServerName.trim() : "";
  const tool = typeof data.mcpToolName === "string" ? data.mcpToolName.trim() : "";
  if (server.length > 0 && tool.length > 0) return { kind: "mcp", server, tool };
  return typeof data.toolName === "string" && COPILOT_SEARCH_TOOLS.has(data.toolName)
    ? { kind: "search" }
    : undefined;
}

export function makeCopilotSubagentRouting() {
  const sessions = new Map<string, CopilotSessionAttribution>();
  const session = (sessionId: string) => {
    let current = sessions.get(sessionId);
    if (current === undefined) {
      current = { delta: undefined, taskByAgentId: new Map(), toolIdentityByCallId: new Map() };
      sessions.set(sessionId, current);
    }
    return current;
  };
  const release = (sessionId: string, current: CopilotSessionAttribution) => {
    if (
      current.delta === undefined &&
      current.taskByAgentId.size === 0 &&
      current.toolIdentityByCallId.size === 0
    ) {
      sessions.delete(sessionId);
    }
  };

  const registerExtensions = (context: AcpAdapterExtensionContext) =>
    context.runtime.handleExtNotification(COPILOT_SESSION_EVENT, CopilotSessionEvent, (event) => {
      const data = event.data ?? {};
      switch (event.type) {
        case "assistant.message_delta":
        case "assistant.reasoning_delta": {
          if (typeof data.deltaContent !== "string") return Effect.void;
          const current = session(event.sessionId);
          // Copilot 1.0.114+ names a subagent's deltas only by agentId, without parentToolCallId.
          const task =
            typeof data.parentToolCallId === "string"
              ? data.parentToolCallId
              : event.agentId === undefined
                ? undefined
                : current.taskByAgentId.get(event.agentId);
          current.delta = {
            kind: event.type,
            text: data.deltaContent,
            ...(task === undefined ? {} : { task }),
          };
          return Effect.void;
        }
        case "subagent.started": {
          if (event.agentId !== undefined && typeof data.toolCallId === "string") {
            session(event.sessionId).taskByAgentId.set(event.agentId, data.toolCallId);
          }
          return Effect.void;
        }
        case "tool.execution_start": {
          const identity = copilotToolIdentity(data);
          if (identity !== undefined && typeof data.toolCallId === "string") {
            session(event.sessionId).toolIdentityByCallId.set(data.toolCallId, identity);
          }
          return Effect.void;
        }
        case "subagent.completed":
        case "subagent.failed": {
          const current = sessions.get(event.sessionId);
          if (current !== undefined && event.agentId !== undefined) {
            current.taskByAgentId.delete(event.agentId);
            release(event.sessionId, current);
          }
          if (typeof data.toolCallId !== "string") return Effect.void;
          // Background tasks end only here; their tool call settles at launch.
          return context.finishSubagent({
            sessionId: event.sessionId,
            childSessionId: childSessionId(data.toolCallId),
            status: event.type === "subagent.failed" ? "failed" : "completed",
            result: typeof data.error === "string" ? data.error : null,
          });
        }
        // Copilot sends no ACP compaction_update; agentId marks a subagent's own compaction.
        // Older Copilot builds report a successful compaction without `outcome`.
        case "session.compaction_complete": {
          if (
            event.agentId !== undefined ||
            data.success !== true ||
            (data.outcome !== undefined && data.outcome !== "applied")
          ) {
            return Effect.void;
          }
          return context.markSessionCompacted(event.sessionId);
        }
        // Copilot holds session/prompt while an attached async shell runs (github/copilot-cli#5293).
        case "assistant.turn_start":
        case "assistant.idle": {
          if (event.agentId !== undefined || data.aborted === true) return Effect.void;
          return context.reportForegroundWork({
            sessionId: event.sessionId,
            state: event.type === "assistant.idle" ? "idle" : "running",
          });
        }
        default:
          return Effect.void;
      }
    });

  const normalizeSessionUpdate = (
    notification: AcpSchema.SessionNotification,
  ): AcpSchema.SessionNotification => {
    const update = notification.update;
    const current = sessions.get(notification.sessionId);
    if (current === undefined) return notification;
    let task: string | undefined;
    let normalized = notification;
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk"
    ) {
      const delta = current.delta;
      current.delta = undefined;
      release(notification.sessionId, current);
      const kind =
        update.sessionUpdate === "agent_message_chunk"
          ? "assistant.message_delta"
          : "assistant.reasoning_delta";
      if (
        delta?.kind === kind &&
        update.content.type === "text" &&
        update.content.text === delta.text
      ) {
        task = delta.task;
      }
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      const agentId = record(record(update._meta)?.[COPILOT_META_KEY])?.agentId;
      task = typeof agentId === "string" ? current.taskByAgentId.get(agentId) : undefined;
      const identity = current.toolIdentityByCallId.get(update.toolCallId);
      if (identity !== undefined) {
        if (update.status === "completed" || update.status === "failed") {
          current.toolIdentityByCallId.delete(update.toolCallId);
          release(notification.sessionId, current);
        }
        normalized = {
          ...notification,
          update:
            identity.kind === "search"
              ? { ...update, kind: "search" }
              : {
                  ...update,
                  _meta: { ...update._meta, serverId: identity.server, toolName: identity.tool },
                },
        };
      }
    }
    return task === undefined ? normalized : { ...normalized, sessionId: childSessionId(task) };
  };

  return { registerExtensions, normalizeSessionUpdate };
}

export function extractCopilotSubagentUpdate(
  tool: AcpToolCallState,
): AcpAdapterSubagentUpdate | undefined {
  const input = record(tool.data.rawInput);
  if (typeof input?.agent_type !== "string" || typeof input.prompt !== "string") return undefined;
  const output = record(tool.data.rawOutput)?.content;
  const background = input.mode === "background";
  const status =
    tool.status === "failed"
      ? "failed"
      : tool.status === "completed" && !background
        ? "completed"
        : "running";
  return {
    nativeTaskId: tool.toolCallId,
    childSessionId: childSessionId(tool.toolCallId),
    prompt: input.prompt,
    title: typeof input.description === "string" ? input.description : null,
    model: typeof input.model === "string" ? input.model : null,
    status,
    result: status !== "running" && typeof output === "string" ? output : null,
  };
}

export interface CopilotQuotaSnapshotData {
  readonly entitlement?: number;
  readonly remaining?: number;
  readonly used?: number;
  readonly percent_remaining?: number;
  readonly used_percent?: number;
  readonly quota_reset_date?: string;
  readonly id?: string;
  readonly name?: string;
}

export interface CopilotUsageResponseData {
  readonly quota_reset_date?: string;
  readonly reset_date?: string;
  readonly quota_snapshots?:
    | Record<string, CopilotQuotaSnapshotData>
    | ReadonlyArray<CopilotQuotaSnapshotData>;
  readonly monthly_quotas?:
    | Record<string, CopilotQuotaSnapshotData>
    | ReadonlyArray<CopilotQuotaSnapshotData>;
  readonly plan?: string;
}

const COPILOT_WINDOW_LABELS: Record<string, string> = {
  chat: "Chat",
  premium_interactions: "Premium Interactions",
  completions: "Code Completions",
  fast_requests: "Fast Requests",
  slow_requests: "Slow Requests",
};

function formatCopilotWindowLabel(id: string, name?: string): string {
  if (name && name.trim().length > 0) return name.trim();
  if (COPILOT_WINDOW_LABELS[id]) return COPILOT_WINDOW_LABELS[id];
  return id
    .split(/[_-]/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export function copilotUsageResponseToLimits(
  response: unknown,
  checkedAt: string,
): ServerProviderUsageLimits {
  if (!response || typeof response !== "object") {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }

  const data = response as CopilotUsageResponseData;
  const topResetDate = data.quota_reset_date || data.reset_date;
  const snapshotsMap = new Map<string, CopilotQuotaSnapshotData>();

  const ingest = (
    source:
      | Record<string, CopilotQuotaSnapshotData>
      | ReadonlyArray<CopilotQuotaSnapshotData>
      | undefined,
  ) => {
    if (!source) return;
    if (Array.isArray(source)) {
      for (const item of source) {
        const id = item.id ?? item.name ?? "default";
        snapshotsMap.set(id, item);
      }
    } else if (typeof source === "object") {
      for (const [key, value] of Object.entries(source)) {
        if (value && typeof value === "object") {
          snapshotsMap.set(key, value);
        }
      }
    }
  };

  ingest(data.quota_snapshots);
  ingest(data.monthly_quotas);

  const windows: ServerProviderUsageWindow[] = [];

  for (const [id, snapshot] of snapshotsMap.entries()) {
    let usedPercent: number | undefined;
    let usedCount: number | undefined;
    let totalCount: number | undefined;

    if (
      typeof snapshot.entitlement === "number" &&
      typeof snapshot.remaining === "number" &&
      Number.isFinite(snapshot.entitlement) &&
      Number.isFinite(snapshot.remaining) &&
      snapshot.entitlement > 0
    ) {
      usedCount = snapshot.entitlement - snapshot.remaining;
      totalCount = snapshot.entitlement;
      usedPercent = clampPercent((usedCount / totalCount) * 100);
    } else if (
      typeof snapshot.entitlement === "number" &&
      typeof snapshot.used === "number" &&
      Number.isFinite(snapshot.entitlement) &&
      Number.isFinite(snapshot.used) &&
      snapshot.entitlement > 0
    ) {
      usedCount = snapshot.used;
      totalCount = snapshot.entitlement;
      usedPercent = clampPercent((usedCount / totalCount) * 100);
    } else if (
      typeof snapshot.used_percent === "number" &&
      Number.isFinite(snapshot.used_percent)
    ) {
      usedPercent = clampPercent(snapshot.used_percent);
      if (typeof snapshot.entitlement === "number" && snapshot.entitlement > 0) {
        totalCount = snapshot.entitlement;
        if (typeof snapshot.remaining === "number") {
          usedCount = snapshot.entitlement - snapshot.remaining;
        } else {
          usedCount = Math.round((usedPercent / 100) * totalCount);
        }
      }
    } else if (
      typeof snapshot.percent_remaining === "number" &&
      Number.isFinite(snapshot.percent_remaining)
    ) {
      usedPercent = clampPercent(100 - snapshot.percent_remaining);
      if (typeof snapshot.entitlement === "number" && snapshot.entitlement > 0) {
        totalCount = snapshot.entitlement;
        if (typeof snapshot.remaining === "number") {
          usedCount = snapshot.entitlement - snapshot.remaining;
        } else {
          usedCount = Math.round((usedPercent / 100) * totalCount);
        }
      }
    }

    if (usedPercent === undefined) continue;

    const resetsAt = snapshot.quota_reset_date || topResetDate || undefined;

    windows.push({
      id,
      kind: "monthly",
      label: formatCopilotWindowLabel(id, snapshot.name),
      usedPercent,
      ...(usedCount !== undefined ? { usedCount } : {}),
      ...(totalCount !== undefined ? { totalCount } : {}),
      unit: "AIC",
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  return windows.length > 0
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

export const readStoredCopilotToken = Effect.fn("readStoredCopilotToken")(function* (
  environment: NodeJS.ProcessEnv = process.env,
) {
  const envToken =
    environment.COPILOT_TOKEN?.trim() ||
    environment.COPILOT_API_KEY?.trim() ||
    environment.GITHUB_TOKEN?.trim() ||
    environment.GH_TOKEN?.trim();
  if (envToken) return envToken;

  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const path = yield* Effect.serviceOption(Path.Path);
  const home = yield* Effect.serviceOption(HostProcess.HomeDirectory);

  const homeDir = Option.isSome(home)
    ? home.value
    : environment.HOME || environment.USERPROFILE || "";

  const candidatePaths: string[] = [];

  if (homeDir) {
    if (Option.isSome(path)) {
      candidatePaths.push(
        path.value.join(homeDir, ".config", "github-copilot", "hosts.json"),
        path.value.join(homeDir, ".config", "github-copilot", "apps.json"),
      );
    } else {
      candidatePaths.push(
        `${homeDir}/.config/github-copilot/hosts.json`,
        `${homeDir}/.config/github-copilot/apps.json`,
      );
    }
  }

  if (environment.LOCALAPPDATA) {
    if (Option.isSome(path)) {
      candidatePaths.push(
        path.value.join(environment.LOCALAPPDATA, "github-copilot", "hosts.json"),
        path.value.join(environment.LOCALAPPDATA, "github-copilot", "apps.json"),
      );
    } else {
      candidatePaths.push(
        `${environment.LOCALAPPDATA}/github-copilot/hosts.json`,
        `${environment.LOCALAPPDATA}/github-copilot/apps.json`,
      );
    }
  }

  if (environment.APPDATA) {
    if (Option.isSome(path)) {
      candidatePaths.push(
        path.value.join(environment.APPDATA, "github-copilot", "hosts.json"),
        path.value.join(environment.APPDATA, "github-copilot", "apps.json"),
      );
    } else {
      candidatePaths.push(
        `${environment.APPDATA}/github-copilot/hosts.json`,
        `${environment.APPDATA}/github-copilot/apps.json`,
      );
    }
  }

  for (const filePath of candidatePaths) {
    let content: string | undefined;
    if (Option.isSome(fs)) {
      const exists = yield* fs.value.exists(filePath).pipe(Effect.orElseSucceed(() => false));
      if (exists) {
        content = yield* fs.value
          .readFileString(filePath)
          .pipe(Effect.orElseSucceed(() => undefined));
      }
    }
    if (!content) continue;

    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object") {
        for (const hostData of Object.values(parsed)) {
          if (hostData && typeof hostData === "object") {
            const token =
              (hostData as { oauth_token?: string; token?: string; access_token?: string })
                .oauth_token ||
              (hostData as { oauth_token?: string; token?: string; access_token?: string }).token ||
              (hostData as { oauth_token?: string; token?: string; access_token?: string })
                .access_token;
            if (typeof token === "string" && token.trim().length > 0) {
              return token.trim();
            }
          }
        }
      }
    } catch {
      // ignore JSON parse error
    }
  }

  return undefined;
});

export const readCopilotUsageLimits = Effect.fn("readCopilotUsageLimits")(function* (
  environment: NodeJS.ProcessEnv = process.env,
) {
  return yield* Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const token = yield* readStoredCopilotToken(environment);

    if (!token) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "No GitHub Copilot authentication token found.",
      });
    }

    const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);

    if (Option.isSome(httpClient)) {
      const request = HttpClientRequest.get("https://api.github.com/copilot_internal/user").pipe(
        HttpClientRequest.bearerToken(token),
        HttpClientRequest.setHeaders({
          Accept: "application/json",
          "User-Agent": "GitHubCopilotChat/0.24.1",
          "Editor-Version": "vscode/1.96.2",
        }),
      );
      const result = yield* httpClient.value.execute(request).pipe(
        Effect.flatMap((response) => {
          if (response.status < 200 || response.status >= 300) {
            return Effect.fail(new Error(`HTTP ${response.status}`));
          }
          return response.json;
        }),
        Effect.map((json) => copilotUsageResponseToLimits(json, checkedAt)),
        Effect.orElseSucceed(() =>
          makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: "Failed to fetch GitHub Copilot usage limits.",
          }),
        ),
      );
      return result;
    }

    return yield* Effect.tryPromise({
      try: async () => {
        const response = await fetch("https://api.github.com/copilot_internal/user", {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "User-Agent": "GitHubCopilotChat/0.24.1",
            "Editor-Version": "vscode/1.96.2",
          },
        });
        if (!response.ok) {
          return makeUnavailableUsageLimits({
            checkedAt,
            reason: "probeFailed",
            message: `GitHub Copilot usage endpoint returned status ${response.status}`,
          });
        }
        const json = await response.json();
        return copilotUsageResponseToLimits(json, checkedAt);
      },
      catch: (cause) =>
        makeUnavailableUsageLimits({
          checkedAt,
          reason: "probeFailed",
          message: cause instanceof Error ? cause.message : "Failed to fetch Copilot usage limits",
        }),
    });
  }).pipe(
    Effect.catchDefect((cause) =>
      Effect.succeed(
        makeUnavailableUsageLimits({
          checkedAt: new Date().toISOString(),
          reason: "probeFailed",
          message: cause instanceof Error ? cause.message : "Failed to fetch Copilot usage limits",
        }),
      ),
    ),
  );
});
