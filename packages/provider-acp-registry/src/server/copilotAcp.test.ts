import { assert, describe, it } from "@effect/vitest";

import { copilotQuotaToLimits, takeCopilotRpcMessages } from "./copilotAcp.ts";

const CHECKED_AT = "2026-03-31T12:00:00.000Z";

const snapshot = (overrides: Record<string, unknown>) => ({
  isUnlimitedEntitlement: false,
  entitlementRequests: 0,
  usedRequests: 0,
  remainingPercentage: 0,
  tokenBasedBilling: true,
  ...overrides,
});

describe("copilotQuotaToLimits", () => {
  it("reports the premium quota of a paid plan in AI credits", () => {
    const limits = copilotQuotaToLimits(
      {
        quotaSnapshots: {
          chat: snapshot({ isUnlimitedEntitlement: true, remainingPercentage: 100 }),
          completions: snapshot({ isUnlimitedEntitlement: true, remainingPercentage: 100 }),
          premium_interactions: snapshot({
            entitlementRequests: 200,
            usedRequests: 126,
            remainingPercentage: 37,
            resetDate: "2027-01-01T00:00:00.000Z",
          }),
        },
      },
      CHECKED_AT,
    );

    assert.deepStrictEqual(limits, {
      checkedAt: CHECKED_AT,
      windows: [
        {
          id: "plan",
          kind: "monthly",
          label: "AI Credits",
          usedPercent: 63,
          usedCount: 126,
          totalCount: 200,
          unit: "AIC",
          resetsAt: "2027-01-01T00:00:00.000Z",
        },
      ],
    });
  });

  it("reports the chat quota of Copilot Free, whose premium quota has no entitlement", () => {
    const limits = copilotQuotaToLimits(
      {
        quotaSnapshots: {
          chat: snapshot({ entitlementRequests: 200, usedRequests: 200, remainingPercentage: 0 }),
          completions: snapshot({ entitlementRequests: 2000, remainingPercentage: 100 }),
          premium_interactions: snapshot({}),
        },
      },
      CHECKED_AT,
    );

    assert.strictEqual(limits.windows.length, 1);
    assert.strictEqual(limits.windows[0]?.usedPercent, 100);
    assert.strictEqual(limits.windows[0]?.totalCount, 200);
  });

  it("keeps legacy premium requests out of the credit unit", () => {
    const limits = copilotQuotaToLimits(
      {
        quotaSnapshots: {
          premium_interactions: snapshot({
            entitlementRequests: 300,
            usedRequests: 75,
            remainingPercentage: 75,
            tokenBasedBilling: false,
          }),
        },
      },
      CHECKED_AT,
    );

    assert.strictEqual(limits.windows[0]?.label, "Premium Requests");
    assert.isUndefined(limits.windows[0]?.unit);
  });

  it("has no limit to show for an unlimited plan", () => {
    const limits = copilotQuotaToLimits(
      {
        quotaSnapshots: {
          premium_interactions: snapshot({ isUnlimitedEntitlement: true, entitlementRequests: -1 }),
        },
      },
      CHECKED_AT,
    );

    assert.strictEqual(limits.unavailable?.reason, "unsupported");
    assert.strictEqual(copilotQuotaToLimits({}, CHECKED_AT).unavailable?.reason, "probeFailed");
  });
});

describe("takeCopilotRpcMessages", () => {
  const frame = (message: unknown) => {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
  };

  it("waits for a frame split across chunks and counts its length in bytes", () => {
    const stream = Buffer.concat([frame({ id: 1, result: "é✓" }), frame({ id: 2 })]);
    const first = takeCopilotRpcMessages(stream.subarray(0, 30));
    assert.deepStrictEqual(first.messages, []);

    const second = takeCopilotRpcMessages(Buffer.concat([first.rest, stream.subarray(30)]));
    assert.deepStrictEqual(second.messages, [{ id: 1, result: "é✓" }, { id: 2 }]);
    assert.strictEqual(second.rest.length, 0);
  });
});
