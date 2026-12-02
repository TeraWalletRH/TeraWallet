import { describe, expect, test } from "bun:test";
import { calculateMonthlySpending } from "../src/spending";

describe("calculateMonthlySpending function", () => {
  test("groups transaction history by YYYY-MM month correctly", () => {
    const history = [
      { createdAt: "2026-10-02T12:00:00Z", action: "TRANSFER" },
      { createdAt: "2026-10-05T14:30:00Z", action: "SWAP" },
      { createdAt: "2026-09-15T09:00:00Z", action: "BRIDGE" },
    ];

    const result = calculateMonthlySpending(history);

    expect(result.length).toBe(2);
    expect(result[0].month).toBe("2026-10");
    expect(result[0].totalTxCount).toBe(2);
    expect(result[0].transferCount).toBe(1);
    expect(result[0].swapCount).toBe(1);

    expect(result[1].month).toBe("2026-09");
    expect(result[1].totalTxCount).toBe(1);
    expect(result[1].bridgeCount).toBe(1);
  });

  test("handles empty array gracefully", () => {
    const result = calculateMonthlySpending([]);
    expect(result).toEqual([]);
  });

  test("ignores items with invalid dates", () => {
    const history = [{ action: "TRANSFER" }, { createdAt: "invalid-date", action: "SWAP" }];
    const result = calculateMonthlySpending(history);
    expect(result).toEqual([]);
  });

  test("groups by month when createdAt is a numeric epoch-ms timestamp, the shape every real transaction is stored in", () => {
    const history = [
      { createdAt: Date.UTC(2026, 9, 2, 12, 0, 0), action: "TRANSFER" }, // 2026-10-02
      { createdAt: Date.UTC(2026, 9, 5, 14, 30, 0), action: "SWAP" }, // 2026-10-05
      { createdAt: Date.UTC(2026, 8, 15, 9, 0, 0), action: "BRIDGE" }, // 2026-09-15
    ];

    const result = calculateMonthlySpending(history);

    expect(result.length).toBe(2);
    expect(result[0].month).toBe("2026-10");
    expect(result[0].totalTxCount).toBe(2);
    expect(result[0].transferCount).toBe(1);
    expect(result[0].swapCount).toBe(1);

    expect(result[1].month).toBe("2026-09");
    expect(result[1].totalTxCount).toBe(1);
    expect(result[1].bridgeCount).toBe(1);
  });
});
