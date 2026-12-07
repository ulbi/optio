import { describe, expect, it } from "vitest";
import { RunStartError } from "@optio/container-runtime";
import { transientStartRetry } from "./pr-review-worker.js";

const MAX = 3;

describe("transientStartRetry", () => {
  it("requeues a run whose start failed on empty output with attempts left", () => {
    const err = new RunStartError("empty", "", { emptyOutput: true, attempts: 3 });
    expect(transientStartRetry(err, 0, MAX)).toEqual({ requeue: true, nextAttempts: 1 });
    expect(transientStartRetry(err, 2, MAX)).toEqual({ requeue: true, nextAttempts: 3 });
  });

  it("fails the run once the attempts are exhausted", () => {
    const err = new RunStartError("empty", "", { emptyOutput: true, attempts: 3 });
    expect(transientStartRetry(err, 3, MAX)).toEqual({ requeue: false, nextAttempts: 3 });
    expect(transientStartRetry(err, 9, MAX)).toEqual({ requeue: false, nextAttempts: 9 });
  });

  it("never requeues output that proves the script ran and failed", () => {
    const err = new RunStartError("script failed", "boom", { emptyOutput: false });
    expect(transientStartRetry(err, 0, MAX)).toEqual({ requeue: false, nextAttempts: 0 });
  });

  it("never requeues an unrelated error", () => {
    expect(transientStartRetry(new Error("database down"), 0, MAX)).toEqual({
      requeue: false,
      nextAttempts: 0,
    });
  });
});
