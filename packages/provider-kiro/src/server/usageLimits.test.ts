import { describe, expect, it } from "@effect/vitest";
import { kiroBalanceResponseToLimits } from "./usageLimits.ts";

describe("Kiro usage limits", () => {
  const checkedAt = "2026-10-15T00:00:00.000Z";

  it("calculates usage percentage from credits total and remaining", () => {
    const limits = kiroBalanceResponseToLimits(
      {
        credits: {
          total: 1000,
          remaining: 750,
          resetsAt: "2026-11-01T00:00:00.000Z",
        },
      },
      checkedAt,
    );

    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: 25,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("uses explicit usedPercent when provided in credits", () => {
    const limits = kiroBalanceResponseToLimits(
      {
        credits: {
          usedPercent: 42.5,
          resetsAt: "2026-11-01T00:00:00.000Z",
        },
      },
      checkedAt,
    );

    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: 42.5,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("calculates usage from flat limit and used values", () => {
    const limits = kiroBalanceResponseToLimits(
      {
        limit: 500,
        used: 100,
        resets_at: "2026-11-01T00:00:00.000Z",
      },
      checkedAt,
    );

    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: 20,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("calculates usage from flat limit and balance values", () => {
    const limits = kiroBalanceResponseToLimits(
      {
        limit: 200,
        balance: 50,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
      checkedAt,
    );

    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: 75,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("parses predefined windows array", () => {
    const limits = kiroBalanceResponseToLimits(
      {
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session Credits",
            usedPercent: 10,
          },
          {
            id: "monthly",
            kind: "monthly",
            label: "Monthly Allowance",
            usedPercent: 60,
            resetsAt: "2026-11-01T00:00:00.000Z",
          },
        ],
      },
      checkedAt,
    );

    expect(limits.windows).toEqual([
      {
        id: "session",
        kind: "session",
        label: "Session Credits",
        usedPercent: 10,
      },
      {
        id: "monthly",
        kind: "monthly",
        label: "Monthly Allowance",
        usedPercent: 60,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("parses quota object with limit and remaining", () => {
    const limits = kiroBalanceResponseToLimits(
      {
        quota: {
          limit: 1000,
          remaining: 300,
          resetsAt: "2026-11-01T00:00:00.000Z",
        },
      },
      checkedAt,
    );

    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "Credits",
        usedPercent: 70,
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("returns unavailable when input is empty or invalid", () => {
    const limits = kiroBalanceResponseToLimits({}, checkedAt);
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable?.reason).toBe("unsupported");
  });
});
