import { describe, expect, it } from "@effect/vitest";
import { kiroBalanceResponseToLimits, kiroCliUsageToLimits } from "./usageLimits.ts";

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
        usedCount: 250,
        totalCount: 1000,
        unit: "Credits",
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
        usedCount: 100,
        totalCount: 500,
        unit: "Credits",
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
        usedCount: 150,
        totalCount: 200,
        unit: "Credits",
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
        usedCount: 700,
        totalCount: 1000,
        unit: "Credits",
        resetsAt: "2026-11-01T00:00:00.000Z",
      },
    ]);
  });

  it("parses kiro cli /usage output with plan and credits", () => {
    const output = `
Estimated Usage | resets on 2026-01-15 | KIRO POWER
Credits (47.90 of 50.00 covered in plan)
Bonus (2.10 of 10.00 bonus credits)
    `;
    const limits = kiroCliUsageToLimits(output, checkedAt);
    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "KIRO POWER Credits",
        usedPercent: 83.33,
        usedCount: 50,
        totalCount: 60,
        unit: "Credits",
        resetsAt: "2026-01-15T00:00:00.000Z",
      },
    ]);
  });

  it("parses kiro cli /usage output with formatted numbers and commas", () => {
    const output = `
Estimated Usage | resets on 2026-02-01 | KIRO POWER
Credits (7,095.84 / 10,000.00 covered in plan)
    `;
    const limits = kiroCliUsageToLimits(output, checkedAt);
    expect(limits.windows).toEqual([
      {
        id: "credits",
        kind: "monthly",
        label: "KIRO POWER Credits",
        usedPercent: 70.96,
        usedCount: 7095.84,
        totalCount: 10000,
        unit: "Credits",
        resetsAt: "2026-02-01T00:00:00.000Z",
      },
    ]);
  });

  it("returns unavailable when kiro cli says not logged in", () => {
    const output = "Not logged in";
    const limits = kiroCliUsageToLimits(output, checkedAt);
    expect(limits.unavailable?.reason).toBe("probeFailed");
    expect(limits.windows).toEqual([]);
  });

  it("returns unavailable when input is empty or invalid", () => {
    const limits = kiroBalanceResponseToLimits({}, checkedAt);
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable?.reason).toBe("unsupported");
  });
});
