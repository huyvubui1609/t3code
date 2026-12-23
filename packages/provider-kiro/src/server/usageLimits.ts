import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import type { KiroSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { runKiroCli } from "./status.ts";

export interface KiroBalanceData {
  readonly credits?: {
    readonly total?: number;
    readonly used?: number;
    readonly remaining?: number;
    readonly usedPercent?: number;
    readonly used_percent?: number;
    readonly resetsAt?: string;
    readonly resets_at?: string;
    readonly resetAt?: string;
  };
  readonly balance?: number;
  readonly limit?: number;
  readonly used?: number;
  readonly usedPercent?: number;
  readonly used_percent?: number;
  readonly remaining_credits?: number;
  readonly total_credits?: number;
  readonly resetsAt?: string;
  readonly resets_at?: string;
  readonly resetAt?: string;
  readonly quota?: {
    readonly used?: number;
    readonly limit?: number;
    readonly remaining?: number;
    readonly usedPercent?: number;
    readonly resetsAt?: string;
  };
  readonly windows?: ReadonlyArray<{
    readonly id: string;
    readonly kind?: "session" | "weekly" | "monthly" | "other";
    readonly label?: string;
    readonly usedPercent: number;
    readonly resetsAt?: string;
    readonly windowDurationMins?: number;
  }>;
}

/** Converts raw Kiro balance JSON into ServerProviderUsageLimits */
export function kiroBalanceResponseToLimits(
  response: unknown,
  checkedAt: string,
): ServerProviderUsageLimits {
  if (typeof response !== "object" || response === null) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }

  const data = response as KiroBalanceData;

  // 1. Array of windows provided directly
  if (Array.isArray(data.windows) && data.windows.length > 0) {
    const windows: ServerProviderUsageWindow[] = [];
    for (const w of data.windows) {
      if (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent)) {
        windows.push({
          id: w.id || "credits",
          kind: w.kind ?? "monthly",
          label: w.label || "Credits",
          usedPercent: clampPercent(w.usedPercent),
          ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
          ...(w.windowDurationMins ? { windowDurationMins: w.windowDurationMins } : {}),
        });
      }
    }
    if (windows.length > 0) {
      return makeUsageLimits({ checkedAt, windows });
    }
  }

  // 2. Nested credits object
  if (data.credits && typeof data.credits === "object") {
    const c = data.credits;
    let usedPercent: number | undefined;
    let usedCount: number | undefined;
    let totalCount: number | undefined;

    if (typeof c.total === "number" && typeof c.remaining === "number" && c.total > 0) {
      usedCount = Math.round((c.total - c.remaining) * 100) / 100;
      totalCount = Math.round(c.total * 100) / 100;
      usedPercent = (usedCount / totalCount) * 100;
    } else if (typeof c.total === "number" && typeof c.used === "number" && c.total > 0) {
      usedCount = Math.round(c.used * 100) / 100;
      totalCount = Math.round(c.total * 100) / 100;
      usedPercent = (usedCount / totalCount) * 100;
    } else if (typeof c.usedPercent === "number") {
      usedPercent = c.usedPercent;
    } else if (typeof c.used_percent === "number") {
      usedPercent = c.used_percent;
    }

    if (usedPercent !== undefined && Number.isFinite(usedPercent)) {
      const resetsAt = c.resetsAt ?? c.resets_at ?? c.resetAt;
      return makeUsageLimits({
        checkedAt,
        windows: [
          {
            id: "credits",
            kind: "monthly",
            label: "Credits",
            usedPercent: clampPercent(usedPercent),
            ...(usedCount !== undefined ? { usedCount } : {}),
            ...(totalCount !== undefined ? { totalCount } : {}),
            unit: "Credits",
            ...(resetsAt ? { resetsAt } : {}),
          },
        ],
      });
    }
  }

  // 3. Flat balance or quota object
  let usedPercent: number | undefined;
  let usedCount: number | undefined;
  let totalCount: number | undefined;

  if (data.quota && typeof data.quota === "object") {
    const q = data.quota;
    if (typeof q.limit === "number" && typeof q.used === "number" && q.limit > 0) {
      usedCount = Math.round(q.used * 100) / 100;
      totalCount = Math.round(q.limit * 100) / 100;
      usedPercent = (usedCount / totalCount) * 100;
    } else if (typeof q.limit === "number" && typeof q.remaining === "number" && q.limit > 0) {
      usedCount = Math.round((q.limit - q.remaining) * 100) / 100;
      totalCount = Math.round(q.limit * 100) / 100;
      usedPercent = (usedCount / totalCount) * 100;
    } else if (typeof q.usedPercent === "number") {
      usedPercent = q.usedPercent;
    }
  } else if (typeof data.limit === "number" && typeof data.used === "number" && data.limit > 0) {
    usedCount = Math.round(data.used * 100) / 100;
    totalCount = Math.round(data.limit * 100) / 100;
    usedPercent = (usedCount / totalCount) * 100;
  } else if (
    typeof data.total_credits === "number" &&
    typeof data.remaining_credits === "number" &&
    data.total_credits > 0
  ) {
    usedCount = Math.round((data.total_credits - data.remaining_credits) * 100) / 100;
    totalCount = Math.round(data.total_credits * 100) / 100;
    usedPercent = (usedCount / totalCount) * 100;
  } else if (
    typeof data.limit === "number" &&
    typeof data.balance === "number" &&
    data.limit > 0
  ) {
    usedCount = Math.round((data.limit - data.balance) * 100) / 100;
    totalCount = Math.round(data.limit * 100) / 100;
    usedPercent = (usedCount / totalCount) * 100;
  } else if (typeof data.usedPercent === "number") {
    usedPercent = data.usedPercent;
  } else if (typeof data.used_percent === "number") {
    usedPercent = data.used_percent;
  }

  if (usedPercent !== undefined && Number.isFinite(usedPercent)) {
    const resetsAt =
      data.resetsAt ?? data.resets_at ?? data.resetAt ?? data.quota?.resetsAt;
    return makeUsageLimits({
      checkedAt,
      windows: [
        {
          id: "credits",
          kind: "monthly",
          label: "Credits",
          usedPercent: clampPercent(usedPercent),
          ...(usedCount !== undefined ? { usedCount } : {}),
          ...(totalCount !== undefined ? { totalCount } : {}),
          unit: "Credits",
          ...(resetsAt ? { resetsAt } : {}),
        },
      ],
    });
  }

  return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

/** Parses stdout of `kiro-cli chat --no-interactive "/usage"` */
export function kiroCliUsageToLimits(
  output: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  if (!output || typeof output !== "string") {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }

  // Strip ANSI escape codes
  const clean = output.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim();

  if (/not logged in/i.test(clean)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Not logged in to Kiro.",
    });
  }

  // Parse header: Estimated Usage | resets on YYYY-MM-DD | KIRO POWER
  const headerMatch = clean.match(/Estimated Usage\s*\|\s*resets on ([0-9-]+)\s*\|\s*(.*)/i);
  let resetsAt: string | undefined;
  let plan: string | undefined;
  if (headerMatch) {
    const rawDate = headerMatch[1]?.trim();
    if (rawDate) {
      try {
        resetsAt = new Date(`${rawDate}T00:00:00.000Z`).toISOString();
      } catch {
        // keep undefined
      }
    }
    plan = headerMatch[2]?.trim();
  }

  // Sum all "(X of Y" occurrences (covering plan credits, bonus credits, trial credits)
  const creditMatches = [...clean.matchAll(/\(([0-9.]+)\s+of\s+([0-9.]+)/gi)];
  let totalUsed = 0;
  let totalLimit = 0;
  let hasCredits = false;

  for (const match of creditMatches) {
    const used = parseFloat(match[1] ?? "");
    const limit = parseFloat(match[2] ?? "");
    if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
      totalUsed += used;
      totalLimit += limit;
      hasCredits = true;
    }
  }

  if (hasCredits && totalLimit > 0) {
    const usedPercent = clampPercent((totalUsed / totalLimit) * 100);
    return makeUsageLimits({
      checkedAt,
      windows: [
        {
          id: "credits",
          kind: "monthly",
          label: plan ? `${plan} Credits` : "Plan Credits",
          usedPercent,
          usedCount: Math.round(totalUsed * 100) / 100,
          totalCount: Math.round(totalLimit * 100) / 100,
          unit: "Credits",
          ...(resetsAt ? { resetsAt } : {}),
        },
      ],
    });
  }

  return makeUnavailableUsageLimits({
    checkedAt,
    reason: "probeFailed",
    message: "Could not parse Kiro credits.",
  });
}

export const readKiroUsageLimits = Effect.fn("readKiroUsageLimits")(function* (
  settings: KiroSettings,
  environment: NodeJS.ProcessEnv = process.env,
  instanceId?: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }

  const probeTimeoutMs = resolveProviderProbeTimeoutMs("kiro", 90_000, environment);

  return yield* Effect.gen(function* () {
    // 1. Poll Kiro CLI /usage with isolated HOME for concurrent accounts
    const cliEnv: NodeJS.ProcessEnv = { ...environment };
    if (environment.KIRO_API_KEY?.trim() && instanceId) {
      const profileDir = NodePath.join(NodeOs.tmpdir(), "t3-kiro-profiles", instanceId);
      try {
        NodeFs.mkdirSync(profileDir, { recursive: true });
        cliEnv.HOME = profileDir;
      } catch {
        // fallback to standard env
      }
    }

    const cliResult = yield* runKiroCli(
      settings,
      ["chat", "--no-interactive", "/usage"],
      cliEnv,
    ).pipe(
      Effect.timeout(`${probeTimeoutMs} millis`),
      Effect.option,
    );

    if (Option.isSome(cliResult)) {
      const combined = `${cliResult.value.stdout}\n${cliResult.value.stderr}`.trim();
      const limits = kiroCliUsageToLimits(combined, checkedAt);
      if (limits.windows.length > 0) return limits;
    }

    // 2. Check local auth/cache files
    const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
    const path = yield* Effect.serviceOption(Path.Path);
    const homeDir = yield* HostProcess.HomeDirectory;

    if (Option.isSome(fs) && Option.isSome(path)) {
      const cacheFiles = [
        path.value.join(homeDir, ".kiro", "cache", "balance.json"),
        path.value.join(homeDir, ".kiro", "auth.json"),
        path.value.join(homeDir, ".kiro", "credentials.json"),
      ];

      for (const filePath of cacheFiles) {
        const exists = yield* fs.value.exists(filePath).pipe(Effect.orElseSucceed(() => false));
        if (!exists) continue;
        const content = yield* fs.value.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
        if (!content.trim()) continue;
        try {
          const parsed = JSON.parse(content);
          const limits = kiroBalanceResponseToLimits(parsed, checkedAt);
          if (limits.windows.length > 0) return limits;
        } catch {
          // continue
        }
      }
    }

    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "Kiro could not read usage limits.",
    });
  }).pipe(
    Effect.timeout(`${probeTimeoutMs + 5_000} millis`),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Kiro usage limits probe timed out.",
      }),
    ),
  );
});
