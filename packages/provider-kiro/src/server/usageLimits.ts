import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import type { KiroSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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

    if (typeof c.usedPercent === "number") {
      usedPercent = c.usedPercent;
    } else if (typeof c.used_percent === "number") {
      usedPercent = c.used_percent;
    } else if (typeof c.total === "number" && typeof c.remaining === "number" && c.total > 0) {
      usedPercent = ((c.total - c.remaining) / c.total) * 100;
    } else if (typeof c.total === "number" && typeof c.used === "number" && c.total > 0) {
      usedPercent = (c.used / c.total) * 100;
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
            ...(resetsAt ? { resetsAt } : {}),
          },
        ],
      });
    }
  }

  // 3. Flat balance or quota object
  let usedPercent: number | undefined;
  if (typeof data.usedPercent === "number") {
    usedPercent = data.usedPercent;
  } else if (typeof data.used_percent === "number") {
    usedPercent = data.used_percent;
  } else if (data.quota && typeof data.quota === "object") {
    const q = data.quota;
    if (typeof q.usedPercent === "number") {
      usedPercent = q.usedPercent;
    } else if (typeof q.limit === "number" && typeof q.used === "number" && q.limit > 0) {
      usedPercent = (q.used / q.limit) * 100;
    } else if (typeof q.limit === "number" && typeof q.remaining === "number" && q.limit > 0) {
      usedPercent = ((q.limit - q.remaining) / q.limit) * 100;
    }
  } else if (typeof data.limit === "number" && typeof data.used === "number" && data.limit > 0) {
    usedPercent = (data.used / data.limit) * 100;
  } else if (
    typeof data.total_credits === "number" &&
    typeof data.remaining_credits === "number" &&
    data.total_credits > 0
  ) {
    usedPercent = ((data.total_credits - data.remaining_credits) / data.total_credits) * 100;
  } else if (
    typeof data.limit === "number" &&
    typeof data.balance === "number" &&
    data.limit > 0
  ) {
    usedPercent = ((data.limit - data.balance) / data.limit) * 100;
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
          ...(resetsAt ? { resetsAt } : {}),
        },
      ],
    });
  }

  return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
}

export const readKiroUsageLimits = Effect.fn("readKiroUsageLimits")(function* (
  settings: KiroSettings,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }

  return yield* Effect.gen(function* () {
    // 1. Poll Kiro CLI balance
    const cliResult = yield* runKiroCli(
      settings,
      ["balance", "--format", "json"],
      environment,
    ).pipe(
      Effect.timeout("10 seconds"),
      Effect.option,
    );

    if (Option.isSome(cliResult) && cliResult.value.code === 0) {
      try {
        const parsed = JSON.parse(cliResult.value.stdout.trim());
        const limits = kiroBalanceResponseToLimits(parsed, checkedAt);
        if (limits.windows.length > 0) return limits;
      } catch {
        // Fall through to file cache
      }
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

    return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  }).pipe(
    Effect.timeout("12 seconds"),
    Effect.orElseSucceed(() =>
      makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: "Kiro could not read usage limits.",
      }),
    ),
  );
});
