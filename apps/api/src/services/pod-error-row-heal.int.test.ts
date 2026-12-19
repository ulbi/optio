/**
 * An agent_pods row stuck in `error` while its real pod is back to running
 * (externally restored, restarted): only a named StatefulSet repo pod is
 * healed back to ready and used. Bare pods and other pools keep their own
 * recovery/teardown lifecycle — a status read must never revive a pod whose
 * row has since moved on (sweep, retirement, deletion).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { agentPods, podHealthEvents } from "../db/schema.js";

type Deferred = { promise: Promise<void>; resolve: () => void };
type Gate = { entered: Deferred; release: Deferred };

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const running = new Set<string>();
const destroyed: string[] = [];
let apiDown = false;
const failNames = new Set<string>();
let statusGate: (Gate & { name: string }) | null = null;
let destroyGate: Gate | null = null;
let midStatusWrite: ((name: string) => Promise<void>) | null = null;
vi.mock("./container-service.js", () => ({
  getRuntime: () => ({
    status: async (h: { name: string }) => {
      if (apiDown || failNames.has(h.name)) {
        throw Object.assign(new Error("Service Unavailable"), { code: 503 });
      }
      if (statusGate?.name === h.name) {
        const gate = statusGate;
        statusGate = null;
        gate.entered.resolve();
        await gate.release.promise;
        return { state: "running" };
      }
      if (!running.has(h.name)) throw Object.assign(new Error("pods not found"), { code: 404 });
      if (midStatusWrite) {
        const write = midStatusWrite;
        midStatusWrite = null;
        await write(h.name);
      }
      return { state: "running" };
    },
    destroy: async (h: { name: string }) => {
      if (destroyGate) {
        const gate = destroyGate;
        destroyGate = null;
        gate.entered.resolve();
        await gate.release.promise;
      }
      destroyed.push(h.name);
      return true;
    },
  }),
}));

vi.mock("../logger.js", () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from "../logger.js";
import { getRuntime } from "./container-service.js";
import * as podPool from "./agent-pod-pool.js";

let key = 0;
const nextKey = () => `heal-key-${++key}-${Date.now()}`;

function pauseStatus(name: string) {
  const gate = { entered: deferred(), release: deferred() };
  statusGate = { ...gate, name };
  return gate;
}

function pauseDestroy() {
  destroyGate = { entered: deferred(), release: deferred() };
  return destroyGate;
}

async function waitFor(gate: Promise<void>, what: string) {
  await Promise.race([
    gate,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), 3_000),
    ),
  ]);
}

async function errorRow(
  poolKey: string,
  over: Partial<typeof agentPods.$inferInsert> & { up?: boolean } = {},
) {
  const { up = true, ...values } = over;
  const name = `pod-${poolKey}-${values.instanceIndex ?? 0}-${Math.random().toString(36).slice(2, 6)}`;
  const rowValues = {
    isolationKey: "test-boundary",
    pool: "repo",
    poolKey,
    state: "error",
    managedBy: "statefulset",
    podName: name,
    statefulSetName: `sts-${poolKey}`,
    errorMessage: "Pod crashed: container died",
    ...values,
  };
  const [row] = await db
    .insert(agentPods)
    .values(rowValues as typeof agentPods.$inferInsert)
    .returning();
  if (up && row.podName) running.add(row.podName);
  return row;
}

async function ensuredErrorRow(
  poolKey: string,
  over: Partial<typeof agentPods.$inferInsert> & { up?: boolean } = {},
) {
  return errorRow(poolKey, { workloadEnsured: true, ...over });
}

function creator(poolKey: string, pool: podPool.PodPool = "repo") {
  const created: number[] = [];
  return {
    created,
    create: async (instanceIndex: number) => {
      created.push(instanceIndex);
      const row = await podPool.insertPod({
        isolationKey: "test-boundary",
        pool,
        poolKey,
        instanceIndex,
      });
      const ready = await podPool.markPodReady(row.id, {
        podName: `new-${poolKey}-${instanceIndex}`,
        podId: null,
      });
      running.add(ready.podName!);
      return ready;
    },
  };
}

const restore = {
  workloadGone: async () => false,
  recreate: async () => {
    throw new Error("recreate must not run while the workload exists");
  },
};

function pick(
  k: string,
  opts: Partial<Parameters<typeof podPool.pickPod>[2]> = {},
  c = creator(k),
) {
  return podPool.pickPod("repo", k, {
    isolationKey: "test-boundary",
    maxAgentsPerPod: 2,
    maxPodInstances: 1,
    create: c.create,
    restore,
    ...opts,
  });
}

beforeEach(() => {
  running.clear();
  destroyed.length = 0;
  failNames.clear();
  apiDown = false;
  statusGate = null;
  destroyGate = null;
  midStatusWrite = null;
  vi.clearAllMocks();
});

describe("an error row whose real pod is running", () => {
  it("pickPod heals the row and returns it instead of throwing Pod needs recovery", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);

    const picked = await pick(k, {}, c);

    expect(picked.id).toBe(row.id);
    expect(picked.state).toBe("ready");
    expect(picked.errorMessage).toBeNull();
    expect(c.created).toEqual([]);
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });

  it("pickPod heals an error row reached via preferredPodId", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);

    const picked = await pick(k, { preferredPodId: row.id }, c);

    expect(picked.id).toBe(row.id);
    expect(picked.state).toBe("ready");
    expect(c.created).toEqual([]);
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });
});

describe("non-repo pools keep their own lifecycle", () => {
  it.each(["standalone", "persistent-agent"] as const)(
    "does not heal a running error row in the %s pool",
    async (pool) => {
      const k = nextKey();
      const row = await errorRow(k, {
        pool,
        managedBy: pool === "persistent-agent" ? "job" : "bare-pod",
        statefulSetName: null,
        jobName: pool === "persistent-agent" ? `job-${k}` : null,
      });
      const c = creator(k, pool);

      const picked = await podPool.pickPod(pool, k, {
        isolationKey: "test-boundary",
        maxAgentsPerPod: 2,
        maxPodInstances: 1,
        create: c.create,
      });

      expect(picked.id).not.toBe(row.id);
      expect(picked.state).toBe("ready");
      expect(await podPool.getPod(row.id)).toBeNull();
      expect(c.created).toEqual([0]);
    },
  );

  it.each(["standalone", "persistent-agent"] as const)(
    "does not heal a StatefulSet-shaped error row in the %s pool either",
    async (pool) => {
      const k = nextKey();
      const row = await ensuredErrorRow(k, { pool });

      await expect(
        podPool.pickPod(pool, k, {
          isolationKey: "test-boundary",
          maxAgentsPerPod: 2,
          maxPodInstances: 1,
          create: async () => {
            throw new Error("non-repo pools must not heal statefulset-shaped rows");
          },
        }),
      ).rejects.toThrow("Pod needs recovery; its persistent workspace is retained");
      expect(await podPool.getPod(row.id)).toMatchObject({
        state: "error",
        errorMessage: row.errorMessage,
      });
    },
  );
});

describe("an error row whose real pod is not running keeps the current behaviour", () => {
  it("statefulset: still throws Pod needs recovery and keeps the row", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k, { up: false });
    const c = creator(k);

    await expect(pick(k, {}, c)).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(c.created).toEqual([]);
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      errorMessage: row.errorMessage,
    });
  });

  it("bare pod: still deletes the row", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k, { up: false, managedBy: "bare-pod" });
    const c = creator(k);

    const picked = await pick(k, {}, c);

    expect(await podPool.getPod(row.id)).toBeNull();
    expect(c.created).toEqual([0]);
    expect(picked.state).toBe("ready");
  });
});

describe("waitForProvisioning on an error row whose real pod is running", () => {
  it("heals and returns ready instead of throwing Pod failed", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);

    const ready = await podPool.waitForProvisioning(row, 10_000);

    expect(ready).toMatchObject({ id: row.id, state: "ready" });
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
  });

  it("an error row whose pod is not running still throws Pod failed", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k, { up: false });

    await expect(podPool.waitForProvisioning(row, 2_000)).rejects.toThrow("Pod failed");
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error" });
  });
});

describe("an error row while the cluster cannot be asked", () => {
  it("pickPod never heals and keeps the row in error", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    apiDown = true;

    await expect(pick(k)).rejects.toThrow("Service Unavailable");
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error" });
  });

  it("waitForProvisioning never heals and keeps the row in error", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    apiDown = true;

    await expect(podPool.waitForProvisioning(row, 2_000)).rejects.toThrow("Service Unavailable");
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error" });
  });
});

describe("healing never overwrites a foreign transition", () => {
  it("the row healed meanwhile with another writer's errorMessage: no stomp, no new pod", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    midStatusWrite = async () => {
      await db
        .update(agentPods)
        .set({ state: "ready", errorMessage: "another writer's message" })
        .where(eq(agentPods.id, row.id));
    };

    const picked = await pick(k, {}, c);

    expect(picked.id).toBe(row.id);
    expect(picked.state).toBe("ready");
    expect(picked.errorMessage).toBe("another writer's message");
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "ready",
      errorMessage: "another writer's message",
    });
    expect(c.created).toEqual([]);
  });
});

describe("an unrecoverable error row must not hide healthy pods in the same pool group", () => {
  it("pickPod takes a healthy ready pod behind an error row with no pod name", async () => {
    const k = nextKey();
    const broken = await ensuredErrorRow(k, {
      podName: null,
      activeCount: 0,
      instanceIndex: 0,
    });
    const healthy = await ensuredErrorRow(k, {
      state: "ready",
      errorMessage: null,
      activeCount: 1,
      instanceIndex: 1,
    });

    const picked = await pick(k, { maxAgentsPerPod: 2, maxPodInstances: 2 });

    expect(picked.id).toBe(healthy.id);
    expect(picked.state).toBe("ready");
    expect(await podPool.getPod(broken.id)).toMatchObject({ state: "error", podName: null });
  });

  it("pickPod takes a healthy ready pod behind a ready row whose pod cannot be found", async () => {
    const k = nextKey();
    const gone = await ensuredErrorRow(k, {
      state: "ready",
      errorMessage: null,
      up: false,
      activeCount: 0,
      instanceIndex: 0,
    });
    const healthy = await ensuredErrorRow(k, {
      state: "ready",
      errorMessage: null,
      activeCount: 1,
      instanceIndex: 1,
    });

    const picked = await pick(k, { maxAgentsPerPod: 2, maxPodInstances: 2 });

    expect(picked.id).toBe(healthy.id);
    expect(picked.state).toBe("ready");
    expect(await podPool.getPod(gone.id)).toMatchObject({ state: "ready" });
  });

  it("pickPod heals an error row without a pod name using the running StatefulSet pod at its ordinal", async () => {
    const k = nextKey();
    const sts = `sts-${k}`;
    const row = await ensuredErrorRow(k, {
      podName: null,
      statefulSetName: sts,
      instanceIndex: 0,
      activeCount: 0,
    });
    running.add(`${sts}-0`);

    const picked = await pick(k, { maxPodInstances: 1 });

    expect(picked.id).toBe(row.id);
    expect(picked).toMatchObject({ state: "ready", podName: `${sts}-0`, errorMessage: null });
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "ready",
      podName: `${sts}-0`,
      errorMessage: null,
    });
  });
});

describe("pickPod tolerates unreachable status checks without hiding healthy pods (#8)", () => {
  it("skips an error row whose status check is unreachable and picks a later healthy pod", async () => {
    const k = nextKey();
    const broken = await ensuredErrorRow(k, { instanceIndex: 0, activeCount: 0 });
    const healthy = await ensuredErrorRow(k, {
      state: "ready",
      errorMessage: null,
      instanceIndex: 1,
      activeCount: 1,
    });
    failNames.add(broken.podName!);

    const picked = await pick(k, { maxAgentsPerPod: 2, maxPodInstances: 2 });

    expect(picked.id).toBe(healthy.id);
    expect(picked.state).toBe("ready");
    expect(await podPool.getPod(broken.id)).toMatchObject({ state: "error" });
  });

  it("falls back from an unreachable preferred pod to a healthy ready pod", async () => {
    const k = nextKey();
    const preferred = await ensuredErrorRow(k, {
      state: "ready",
      errorMessage: null,
      instanceIndex: 0,
      activeCount: 0,
    });
    const healthy = await ensuredErrorRow(k, {
      state: "ready",
      errorMessage: null,
      instanceIndex: 1,
      activeCount: 1,
    });
    failNames.add(preferred.podName!);

    const picked = await pick(k, {
      preferredPodId: preferred.id,
      maxAgentsPerPod: 2,
      maxPodInstances: 2,
    });

    expect(picked.id).toBe(healthy.id);
  });

  it("ready StatefulSet rows without a podName are normalised and persisted", async () => {
    const k = nextKey();
    const sts = `sts-${k}`;
    const row = await ensuredErrorRow(k, {
      state: "ready",
      errorMessage: null,
      podName: null,
      statefulSetName: sts,
      instanceIndex: 0,
      activeCount: 0,
    });
    running.add(`${sts}-0`);

    const picked = await pick(k, { maxPodInstances: 1 });

    expect(picked).toMatchObject({ id: row.id, podName: `${sts}-0`, state: "ready" });
    expect(await podPool.getPod(row.id)).toMatchObject({
      podName: `${sts}-0`,
      state: "ready",
    });
  });
});

describe("unensured StatefulSet rows stay out of service", () => {
  it("does not bind a ready unensured row without a podName to its ordinal pod", async () => {
    const k = nextKey();
    const sts = `sts-${k}`;
    const row = await errorRow(k, {
      state: "ready",
      errorMessage: null,
      podName: null,
      workloadEnsured: false,
      statefulSetName: sts,
      instanceIndex: 0,
      activeCount: 0,
    });
    running.add(`${sts}-0`);
    const c = creator(k);

    await expect(pick(k, { maxPodInstances: 1 }, c)).rejects.toThrow();

    expect(await podPool.getPod(row.id)).toMatchObject({ podName: null, state: "ready" });
    expect(c.created).toEqual([]);
  });

  it("does not heal an unensured error row even when its pod name is set and running", async () => {
    const k = nextKey();
    const row = await errorRow(k, { workloadEnsured: false });

    await expect(pick(k)).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );

    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      errorMessage: row.errorMessage,
    });
  });
});

describe("healing never stomps a concurrent provisioning transition (#7)", () => {
  it("a row moved to provisioning during the status check stays provisioning", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    midStatusWrite = async () => {
      await db
        .update(agentPods)
        .set({ state: "provisioning", errorMessage: "another writer is provisioning" })
        .where(eq(agentPods.id, row.id));
    };

    await expect(pick(k, {}, c)).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );

    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "provisioning",
      errorMessage: "another writer is provisioning",
    });
    expect(c.created).toEqual([]);
  });
});

describe("healing is recorded", () => {
  it("two concurrent picks heal an error row once and both use the pod", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);

    const [a, b] = await Promise.all([pick(k, {}, c), pick(k, {}, c)]);

    expect(a.id).toBe(row.id);
    expect(b.id).toBe(row.id);
    expect(c.created).toEqual([]);
    const events = await db
      .select()
      .from(podHealthEvents)
      .where(eq(podHealthEvents.repoPodId, row.id));
    expect(events.filter((e) => e.eventType === "healthy")).toHaveLength(1);
  });

  it("a healed row gets a pod health event and a stdout log with pod and row context", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);

    await pick(k);

    const events = await db
      .select()
      .from(podHealthEvents)
      .where(eq(podHealthEvents.repoPodId, row.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      repoPodId: row.id,
      repoUrl: k,
      eventType: "healthy",
      podName: row.podName,
      message: "Pod recovered",
    });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        podId: row.id,
        podName: row.podName,
        pool: "repo",
        poolKey: k,
        state: "ready",
      }),
      expect.stringContaining("Pod recovered"),
    );
  });
});

describe("a status read that spans a change to the pod row", () => {
  it("does not overwrite a provisioning state written by the health sweep while status was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    const gate = pauseStatus(row.podName!);

    const picking = pick(k, {}, c);
    await waitFor(gate.entered.promise, "the pod status read");

    // Exactly the 404 branch of repo-cleanup-worker.ts: the sweep saw the pod
    // gone and moved the same row to provisioning (to await auto-restart).
    await db
      .update(agentPods)
      .set({
        state: "provisioning",
        activeCount: 0,
        errorMessage: "Pod not found, may be restarting: 404",
        updatedAt: new Date(),
      })
      .where(and(eq(agentPods.id, row.id), ne(agentPods.state, "terminating")));
    gate.release.resolve();

    await expect(picking).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "provisioning",
      podName: row.podName,
      errorMessage: "Pod not found, may be restarting: 404",
    });
    expect(c.created).toEqual([]);
  });

  it("does not heal a pod whose identity was replaced while status was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    const gate = pauseStatus(row.podName!);
    const replacement = `replacement-${row.podName}`;

    const picking = pick(k, {}, c);
    await waitFor(gate.entered.promise, "the pod status read");

    await db
      .update(agentPods)
      .set({ podName: replacement, podId: "replacement-uid", updatedAt: new Date() })
      .where(eq(agentPods.id, row.id));
    running.add(replacement);
    gate.release.resolve();

    await expect(picking).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      podName: replacement,
      podId: "replacement-uid",
    });
    expect(c.created).toEqual([]);
  });

  it("takes the row another healer made ready while this status read was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    const gate = pauseStatus(row.podName!);

    const picking = pick(k, {}, c);
    await waitFor(gate.entered.promise, "the pod status read");

    await db
      .update(agentPods)
      .set({ state: "ready", errorMessage: null, updatedAt: new Date() })
      .where(eq(agentPods.id, row.id));
    gate.release.resolve();

    const picked = await picking;
    expect(picked.id).toBe(row.id);
    expect(picked.state).toBe("ready");
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "ready", errorMessage: null });
    expect(c.created).toEqual([]);
  });

  it("does not heal across a failed same-name recreation while status was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    // Production StatefulSet rows keep the ordinal name as their pod ID.
    await db.update(agentPods).set({ podId: row.podName }).where(eq(agentPods.id, row.id));
    const gate = pauseStatus(row.podName!);

    const picking = pick(k, {}, c);
    await waitFor(gate.entered.promise, "the pod status read");

    // The StatefulSet vanished; another picker recreates it under the same row
    // and fails during ensure: error -> provisioning -> error, same name and ID.
    const current = (await podPool.getPod(row.id))!;
    await podPool.markPodProvisioning(row.id, current.updatedAt);
    await podPool.markPodError(row.id, new Error("ensureStatefulSet failed"));
    gate.release.resolve();

    await expect(picking).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      podName: row.podName,
      podId: row.podName,
    });
    expect(c.created).toEqual([]);
  });

  it("preferredPodId does not heal across a failed same-name recreation while status was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    await db.update(agentPods).set({ podId: row.podName }).where(eq(agentPods.id, row.id));
    const gate = pauseStatus(row.podName!);

    const picking = pick(k, { preferredPodId: row.id }, c);
    await waitFor(gate.entered.promise, "the pod status read");

    const current = (await podPool.getPod(row.id))!;
    await podPool.markPodProvisioning(row.id, current.updatedAt);
    await podPool.markPodError(row.id, new Error("ensureStatefulSet failed"));
    running.delete(row.podName!);
    gate.release.resolve();

    await expect(picking).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      podName: row.podName,
      podId: row.podName,
    });
    expect(c.created).toEqual([]);
  });

  it("waitForProvisioning does not heal across a failed same-name recreation while status was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    await db.update(agentPods).set({ podId: row.podName }).where(eq(agentPods.id, row.id));
    const gate = pauseStatus(row.podName!);

    const waiting = podPool.waitForProvisioning(row, 10_000);
    await waitFor(gate.entered.promise, "the pod status read");

    const current = (await podPool.getPod(row.id))!;
    await podPool.markPodProvisioning(row.id, current.updatedAt);
    await podPool.markPodError(row.id, new Error("ensureStatefulSet failed"));
    running.delete(row.podName!);
    gate.release.resolve();

    await expect(waiting).rejects.toThrow("Pod failed");
    expect(await podPool.getPod(row.id)).toMatchObject({
      state: "error",
      podName: row.podName,
      podId: row.podName,
    });
  });

  it("does not overwrite a row claimed as terminating while status was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    const gate = pauseStatus(row.podName!);

    const picking = pick(k, {}, c);
    await waitFor(gate.entered.promise, "the pod status read");

    await db
      .update(agentPods)
      .set({ state: "terminating", updatedAt: new Date() })
      .where(eq(agentPods.id, row.id));
    gate.release.resolve();

    await expect(picking).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "terminating" });
    expect(c.created).toEqual([]);
  });

  it("does not recreate a row that was deleted while status was paused", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k);
    const c = creator(k);
    const gate = pauseStatus(row.podName!);

    const picking = pick(k, {}, c);
    await waitFor(gate.entered.promise, "the pod status read");

    await db.delete(agentPods).where(eq(agentPods.id, row.id));
    gate.release.resolve();

    await expect(picking).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toBeNull();
    expect(c.created).toEqual([]);
  });
});

describe("pods that are being torn down", () => {
  it("dispatches a fresh pod while a bare repo pod is still being destroyed", async () => {
    const k = nextKey();
    // The state the cleanup worker commits before rt.destroy() (lines 168-182).
    const row = await errorRow(k, { managedBy: "bare-pod", statefulSetName: null });
    const c = creator(k);
    const gate = pauseDestroy();
    const destroying = (async () => {
      const rt = getRuntime();
      await rt.destroy({ id: row.podId ?? row.podName!, name: row.podName! });
      await podPool.deletePod(row.id);
    })();

    try {
      await waitFor(gate.entered.promise, "pod destruction to start");

      const picked = await pick(k, {}, c);

      expect(picked.id).not.toBe(row.id);
      expect(picked.state).toBe("ready");
      expect(await podPool.getPod(row.id)).toBeNull();
      expect(c.created).toEqual([0]);
    } finally {
      gate.release.resolve();
      await destroying;
    }
    expect(destroyed).toContain(row.podName);
  });

  it("does not heal a bare repo pod whose running pod is still listed", async () => {
    const k = nextKey();
    const row = await errorRow(k, { managedBy: "bare-pod", statefulSetName: null });
    const c = creator(k);

    const picked = await pick(k, {}, c);

    expect(picked.id).not.toBe(row.id);
    expect(await podPool.getPod(row.id)).toBeNull();
  });
});

describe("rows that do not name a StatefulSet pod", () => {
  it("does not heal a StatefulSet error row without a podName", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k, { podName: null });
    const c = creator(k);

    await expect(pick(k, {}, c)).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error", podName: null });
    expect(c.created).toEqual([]);
  });

  it("does not heal a StatefulSet error row without a statefulSetName", async () => {
    const k = nextKey();
    const row = await ensuredErrorRow(k, { statefulSetName: null });
    const c = creator(k);

    await expect(pick(k, {}, c)).rejects.toThrow(
      "Pod needs recovery; its persistent workspace is retained",
    );
    expect(await podPool.getPod(row.id)).toMatchObject({ state: "error", statefulSetName: null });
    expect(c.created).toEqual([]);
  });
});
