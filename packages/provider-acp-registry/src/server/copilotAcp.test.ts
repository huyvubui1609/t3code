import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  copilotUsageResponseToLimits,
  readCopilotUsageLimits,
  readStoredCopilotToken,
} from "./copilotAcp.ts";

describe("copilotUsageResponseToLimits", () => {
  const CHECKED_AT = "2026-03-31T12:00:00.000Z";

  it("converts object-based quota_snapshots with used_percent", () => {
    const response = {
      quota_reset_date: "2026-04-01T00:00:00.000Z",
      quota_snapshots: {
        chat: {
          used_percent: 25,
          entitlement: 1000,
          remaining: 750,
        },
        premium_interactions: {
          used_percent: 60,
          entitlement: 100,
          remaining: 40,
        },
      },
    };

    const limits = copilotUsageResponseToLimits(response, CHECKED_AT);
    assert.isUndefined(limits.unavailable);
    assert.strictEqual(limits.checkedAt, CHECKED_AT);
    assert.strictEqual(limits.windows.length, 2);

    const chat = limits.windows.find((w) => w.id === "chat");
    assert.isDefined(chat);
    assert.strictEqual(chat?.label, "Chat");
    assert.strictEqual(chat?.usedPercent, 25);
    assert.strictEqual(chat?.usedCount, 250);
    assert.strictEqual(chat?.totalCount, 1000);
    assert.strictEqual(chat?.unit, "AIC");
    assert.strictEqual(chat?.resetsAt, "2026-04-01T00:00:00.000Z");

    const premium = limits.windows.find((w) => w.id === "premium_interactions");
    assert.isDefined(premium);
    assert.strictEqual(premium?.label, "Premium Interactions");
    assert.strictEqual(premium?.usedPercent, 60);
    assert.strictEqual(premium?.usedCount, 60);
    assert.strictEqual(premium?.totalCount, 100);
    assert.strictEqual(premium?.unit, "AIC");
  });

  it("calculates usedPercent from percent_remaining or entitlement/remaining", () => {
    const response = {
      quota_snapshots: {
        completions: {
          percent_remaining: 35,
          quota_reset_date: "2026-04-15T00:00:00.000Z",
        },
        fast_requests: {
          entitlement: 500,
          remaining: 100,
        },
      },
    };

    const limits = copilotUsageResponseToLimits(response, CHECKED_AT);
    assert.isUndefined(limits.unavailable);
    assert.strictEqual(limits.windows.length, 2);

    const completions = limits.windows.find((w) => w.id === "completions");
    assert.isDefined(completions);
    assert.strictEqual(completions?.label, "Code Completions");
    assert.strictEqual(completions?.usedPercent, 65);
    assert.strictEqual(completions?.resetsAt, "2026-04-15T00:00:00.000Z");

    const fast = limits.windows.find((w) => w.id === "fast_requests");
    assert.isDefined(fast);
    assert.strictEqual(fast?.label, "Fast Requests");
    assert.strictEqual(fast?.usedPercent, 80);
    assert.strictEqual(fast?.usedCount, 400);
    assert.strictEqual(fast?.totalCount, 500);
    assert.strictEqual(fast?.unit, "AIC");
  });

  it("handles array-format quota_snapshots and custom labels", () => {
    const response = {
      reset_date: "2026-05-01T00:00:00.000Z",
      quota_snapshots: [
        {
          id: "custom_agent_budget",
          name: "Agent Budget",
          used_percent: 45,
        },
        {
          id: "special_quota",
          used_percent: 10,
        },
      ],
    };

    const limits = copilotUsageResponseToLimits(response, CHECKED_AT);
    assert.isUndefined(limits.unavailable);
    assert.strictEqual(limits.windows.length, 2);

    const custom = limits.windows.find((w) => w.id === "custom_agent_budget");
    assert.isDefined(custom);
    assert.strictEqual(custom?.label, "Agent Budget");
    assert.strictEqual(custom?.usedPercent, 45);
    assert.strictEqual(custom?.resetsAt, "2026-05-01T00:00:00.000Z");

    const special = limits.windows.find((w) => w.id === "special_quota");
    assert.isDefined(special);
    assert.strictEqual(special?.label, "Special Quota");
    assert.strictEqual(special?.usedPercent, 10);
  });

  it("returns unavailable when no quota information is present", () => {
    const limits = copilotUsageResponseToLimits({}, CHECKED_AT);
    assert.isDefined(limits.unavailable);
    assert.strictEqual(limits.unavailable?.reason, "unsupported");
    assert.strictEqual(limits.windows.length, 0);

    const nullLimits = copilotUsageResponseToLimits(null, CHECKED_AT);
    assert.isDefined(nullLimits.unavailable);
    assert.strictEqual(nullLimits.unavailable?.reason, "unsupported");
  });
});

describe("readStoredCopilotToken", () => {
  it.layer(NodeServices.layer)("reads token from environment variables first", (it) => {
    it.effect("picks COPILOT_TOKEN or GITHUB_TOKEN", () =>
      Effect.gen(function* () {
        const token = yield* readStoredCopilotToken({
          COPILOT_TOKEN: "ghu_copilot_token_123",
          GITHUB_TOKEN: "ghp_other_token",
        });
        assert.strictEqual(token, "ghu_copilot_token_123");
      }),
    );
  });

  it.layer(NodeServices.layer)("reads token from hosts.json when env vars are absent", (it) => {
    it.effect("finds oauth_token in ~/.config/github-copilot/hosts.json", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped();

        const configDir = path.join(tempDir, ".config", "github-copilot");
        yield* fs.makeDirectory(configDir, { recursive: true });

        const hostsFile = path.join(configDir, "hosts.json");
        yield* fs.writeFileString(
          hostsFile,
          JSON.stringify({
            "github.com": {
              user: "octocat",
              oauth_token: "gho_cached_oauth_token",
            },
          }),
        );

        const token = yield* readStoredCopilotToken({}).pipe(
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
        );
        assert.strictEqual(token, "gho_cached_oauth_token");
      }),
    );
  });
});

describe("readCopilotUsageLimits", () => {
  it.layer(NodeServices.layer)("returns unavailable when no token is present", (it) => {
    it.effect("handles missing auth token gracefully", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped();

        const limits = yield* readCopilotUsageLimits({}).pipe(
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
        );
        assert.isDefined(limits.unavailable);
        assert.strictEqual(limits.unavailable?.reason, "unsupported");
      }),
    );
  });

  it.layer(NodeServices.layer)("fetches usage limits via HttpClient without throwing", (it) => {
    it.effect("executes HttpClient request and decodes json", () =>
      Effect.gen(function* () {
        const fakeResponse = {
          quota_reset_date: "2026-04-01T00:00:00.000Z",
          quota_snapshots: {
            chat: {
              used_percent: 25,
              entitlement: 1000,
              remaining: 750,
            },
          },
        };
        const mockHttpClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify(fakeResponse), { status: 200 }),
            ),
          ),
        );

        const limits = yield* readCopilotUsageLimits({ COPILOT_TOKEN: "mock-token" }).pipe(
          Effect.provideService(HttpClient.HttpClient, mockHttpClient),
        );

        assert.isUndefined(limits.unavailable);
        assert.strictEqual(limits.windows.length, 1);
        assert.strictEqual(limits.windows[0]?.id, "chat");
        assert.strictEqual(limits.windows[0]?.usedPercent, 25);
      }),
    );
  });
});
