import { describe, expect, it } from "vitest";
import {
  RELAUNCH_BASE_DELAY_MS,
  RELAUNCH_MAX_DELAY_MS,
  TRANSIENT_RUN_START_FAILURE_CODE,
  decideRelaunch,
  isTransientRunStartFailureCode,
  relaunchBackoffDelayMs,
} from "./pr-review.js";

describe("relaunchBackoffDelayMs", () => {
  it("starts at the base delay and doubles per relaunch", () => {
    expect(relaunchBackoffDelayMs(0)).toBe(RELAUNCH_BASE_DELAY_MS);
    expect(relaunchBackoffDelayMs(1)).toBe(RELAUNCH_BASE_DELAY_MS * 2);
    expect(relaunchBackoffDelayMs(2)).toBe(RELAUNCH_BASE_DELAY_MS * 4);
    expect(relaunchBackoffDelayMs(3)).toBe(RELAUNCH_BASE_DELAY_MS * 8);
  });

  it("caps at the maximum delay", () => {
    expect(relaunchBackoffDelayMs(20)).toBe(RELAUNCH_MAX_DELAY_MS);
    expect(relaunchBackoffDelayMs(99)).toBe(RELAUNCH_MAX_DELAY_MS);
  });
});

describe("isTransientRunStartFailureCode", () => {
  it("accepts only the structured code", () => {
    expect(isTransientRunStartFailureCode(TRANSIENT_RUN_START_FAILURE_CODE)).toBe(true);
    expect(isTransientRunStartFailureCode("RunStartError: empty output")).toBe(false);
    expect(isTransientRunStartFailureCode(null)).toBe(false);
    expect(isTransientRunStartFailureCode(undefined)).toBe(false);
    expect(isTransientRunStartFailureCode("agent crashed")).toBe(false);
  });
});

describe("decideRelaunch", () => {
  const NOW = new Date("2026-12-11T12:00:00Z");
  const future = new Date(NOW.getTime() + 60_000);
  const past = new Date(NOW.getTime() - 60_000);

  it("allows a relaunch under the cap before the delay", () => {
    expect(decideRelaunch({ relaunchCount: 0, relaunchNotBefore: null }, NOW, 3)).toEqual({
      allow: true,
      nextCount: 1,
      nextNotBefore: new Date(NOW.getTime() + RELAUNCH_BASE_DELAY_MS),
    });
    expect(decideRelaunch({ relaunchCount: 2, relaunchNotBefore: past }, NOW, 3)).toEqual({
      allow: true,
      nextCount: 3,
      nextNotBefore: new Date(NOW.getTime() + RELAUNCH_BASE_DELAY_MS * 4),
    });
  });

  it("refuses at the cap", () => {
    expect(decideRelaunch({ relaunchCount: 3, relaunchNotBefore: null }, NOW, 3)).toEqual({
      allow: false,
      reason: "relaunch_cap_reached",
    });
    expect(decideRelaunch({ relaunchCount: 9, relaunchNotBefore: null }, NOW, 3)).toEqual({
      allow: false,
      reason: "relaunch_cap_reached",
    });
  });

  it("refuses while the backoff has not elapsed", () => {
    expect(decideRelaunch({ relaunchCount: 1, relaunchNotBefore: future }, NOW, 3)).toEqual({
      allow: false,
      reason: "relaunch_backoff_pending",
    });
  });
});
