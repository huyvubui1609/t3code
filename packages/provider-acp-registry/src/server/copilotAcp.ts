import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as AcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import type { AcpSpawnInput } from "@t3tools/provider-acp/server/AcpSessionRuntime";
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

const COPILOT_QUOTA_REQUEST_ID = 1;
const COPILOT_QUOTA_TIMEOUT = "30 seconds";
const RPC_HEADER_END = Buffer.from("\r\n\r\n");
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const CopilotQuotaSnapshot = Schema.Struct({
  isUnlimitedEntitlement: Schema.optional(Schema.Boolean),
  entitlementRequests: Schema.optional(Schema.Number),
  usedRequests: Schema.optional(Schema.Number),
  remainingPercentage: Schema.optional(Schema.Number),
  resetDate: Schema.optional(Schema.String),
  tokenBasedBilling: Schema.optional(Schema.Boolean),
});
const decodeCopilotQuota = Schema.decodeUnknownOption(
  Schema.Struct({ quotaSnapshots: Schema.Record(Schema.String, CopilotQuotaSnapshot) }),
);

/** The plan budget Copilot's own `/usage` shows, from an `account.getQuota` result. */
export function copilotQuotaToLimits(quota: unknown, checkedAt: string): ServerProviderUsageLimits {
  const decoded = decodeCopilotQuota(quota);
  if (Option.isNone(decoded)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "GitHub Copilot reported its usage in an unknown format.",
    });
  }
  const { premium_interactions: premium, chat } = decoded.value.quotaSnapshots;
  // Copilot Free meters agent work on the chat quota; its premium quota has no entitlement.
  const plan =
    premium && (premium.isUnlimitedEntitlement || (premium.entitlementRequests ?? 0) > 0)
      ? premium
      : chat;
  const totalCount = plan?.entitlementRequests ?? 0;
  if (!plan || plan.isUnlimitedEntitlement || totalCount <= 0) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }
  const usedCount = plan.usedRequests ?? 0;
  const resetsAt = plan.resetDate
    ? Option.getOrUndefined(Option.map(DateTime.make(plan.resetDate), DateTime.formatIso))
    : undefined;
  return makeUsageLimits({
    checkedAt,
    windows: [
      {
        id: "plan",
        kind: "monthly",
        label: plan.tokenBasedBilling ? "AI Credits" : "Premium Requests",
        usedPercent: clampPercent(
          plan.remainingPercentage === undefined
            ? (usedCount / totalCount) * 100
            : 100 - plan.remainingPercentage,
        ),
        usedCount,
        totalCount,
        // Legacy billing counts premium requests, which are a plan limit and not credits.
        ...(plan.tokenBasedBilling ? { unit: "AIC" } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      },
    ],
  });
}

/** Takes the complete `Content-Length` frames off the front of a headless Copilot stdout buffer. */
export function takeCopilotRpcMessages(buffer: Buffer): {
  readonly messages: ReadonlyArray<unknown>;
  readonly rest: Buffer;
} {
  const messages: Array<unknown> = [];
  let rest = buffer;
  while (true) {
    const headerEnd = rest.indexOf(RPC_HEADER_END);
    if (headerEnd < 0) break;
    const bodyStart = headerEnd + RPC_HEADER_END.length;
    const length = /content-length:\s*(\d+)/i.exec(rest.subarray(0, headerEnd).toString("latin1"));
    if (length === null) {
      rest = rest.subarray(bodyStart);
      continue;
    }
    const bodyEnd = bodyStart + Number(length[1]);
    if (rest.length < bodyEnd) break;
    const message = decodeJson(rest.subarray(bodyStart, bodyEnd).toString("utf8"));
    if (Option.isSome(message)) messages.push(message.value);
    rest = rest.subarray(bodyEnd);
  }
  return { messages, rest };
}

function copilotRpcFrame(message: unknown): Uint8Array {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "latin1"), body]);
}

/**
 * Asks the instance's own Copilot CLI for its quota. The CLI resolves the signed-in account
 * (its `COPILOT_HOME`, wrapper script and keychain), which a token read by T3 Code cannot.
 */
export const readCopilotUsageLimits = Effect.fn("readCopilotUsageLimits")(function* (
  spawn: AcpSpawnInput,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const extendEnv = spawn.extendEnv ?? spawn.env === undefined;
  const args = [
    ...spawn.args.filter((arg) => arg !== "--acp" && arg !== "--stdio"),
    "--headless",
    "--stdio",
    "--no-auto-update",
  ];
  const probe = Effect.gen(function* () {
    const command =
      spawn.shell === false
        ? { command: spawn.command, args, shell: false }
        : yield* resolveSpawnCommand(spawn.command, args, {
            ...(spawn.env ? { env: spawn.env } : {}),
            extendEnv,
          });
    const answered = yield* Deferred.make<void>();
    const child = yield* spawner.spawn(
      ChildProcess.make(command.command, command.args, {
        ...(spawn.cwd ? { cwd: spawn.cwd } : {}),
        ...(spawn.env ? { env: spawn.env } : {}),
        extendEnv,
        shell: command.shell,
        // The server exits by itself once stdin closes, so it stays open until the answer.
        stdin: Stream.concat(
          Stream.make(
            copilotRpcFrame({
              jsonrpc: "2.0",
              id: COPILOT_QUOTA_REQUEST_ID,
              method: "account.getQuota",
              params: {},
            }),
          ),
          Stream.drain(Stream.fromEffect(Deferred.await(answered))),
        ),
        stderr: "ignore",
        forceKillAfter: "5 seconds",
      }),
    );
    const reply = yield* child.stdout.pipe(
      Stream.mapAccum(
        (): Buffer => Buffer.alloc(0),
        (pending, chunk): readonly [Buffer, ReadonlyArray<Record<string, unknown>>] => {
          const taken = takeCopilotRpcMessages(Buffer.concat([pending, chunk]));
          return [
            taken.rest,
            taken.messages.flatMap((message) => {
              const reply = record(message);
              return reply ? [reply] : [];
            }),
          ];
        },
      ),
      Stream.filter((message) => message.id === COPILOT_QUOTA_REQUEST_ID),
      Stream.runHead,
    );
    yield* Deferred.succeed(answered, undefined);
    yield* child.exitCode.pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
    if (Option.isNone(reply)) return failed("GitHub Copilot did not answer the usage request.");
    const error = record(reply.value.error)?.message;
    if (reply.value.error !== undefined) {
      return failed(
        typeof error === "string" && error.trim().length > 0
          ? `GitHub Copilot: ${error.trim()}`
          : "GitHub Copilot could not report its usage.",
      );
    }
    return copilotQuotaToLimits(reply.value.result, checkedAt);
  });
  return yield* probe.pipe(
    Effect.scoped,
    Effect.timeoutOption(COPILOT_QUOTA_TIMEOUT),
    Effect.map(Option.getOrElse(() => failed("GitHub Copilot usage request timed out."))),
    Effect.orElseSucceed(() => failed("Could not start GitHub Copilot to read its usage.")),
  );
});
