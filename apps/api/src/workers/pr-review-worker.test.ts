import { describe, expect, it } from "vitest";
import { RunStartError } from "@optio/container-runtime";
import {
  TRANSIENT_RUN_START_FAILURE_CODE,
  failedRunTransition,
  transientStartRetry,
} from "./pr-review-worker.js";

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

describe("failedRunTransition", () => {
  it("records the structured failure code for a transient start failure", () => {
    const err = new RunStartError("empty", "", { emptyOutput: true, attempts: 3 });
    expect(failedRunTransition(err, "RunStartError: empty")).toEqual({
      errorMessage: "RunStartError: empty",
      failureCode: TRANSIENT_RUN_START_FAILURE_CODE,
    });
  });

  it("records no failure code for an unrelated error", () => {
    expect(failedRunTransition(new Error("database down"), "Error: database down")).toEqual({
      errorMessage: "Error: database down",
      failureCode: null,
    });
  });
});
