/**
 * E2E: MCP-Transport-Validierung (C1-C3) und HTTP-Skip-Warnung (C4) durch
 * den echten API-Server.
 *
 * (a) Create/PATCH: `{name,headers}` ohne url, gemischte Transportfelder,
 * `transport: "http"` ohne url und nicht-URLs werden über die HTTP-API mit
 * 400 abgelehnt — gegen das laufende Produktiv-Bild (`startApiServer`
 * bootet `tsx src/index.ts` gegen echte Postgres/Redis, siehe
 * vitest.e2e.config.ts).
 *
 * (b) Render-Pfad: ein HTTP-only Server erscheint in Claude Codes
 * `.mcp.json`, für einen Nicht-Claude-Harness (Cursor) wird er ausgelassen
 * und die `warnSkippedHttpServers`-Warnung ist in den Server-Logs
 * (`server.logs()`) sichtbar — beides ohne Stub des Renderers: `fake-tape`
 * trägt nur den Inhalt der Setup-Files aus, die der echte
 * `buildAgentEnvironment` schreibt (OPTIO_SETUP_FILES-Blob).
 *
 * N/A: Codex/Gemini als Laufzeit-Harness — die `fake`-Runtime spielt nur
 * claude-förmiges stream-json (`FakeContainerRuntime only plays claude-code
 * stream-json agents`); Cursor ist die einzige spielbare Nicht-Claude-
 * Runtime (siehe harness-mcp.e2e.test.ts). Codex-/Gemini-Rendering bleibt
 * durch die Unit-Tests (harness-config.test.ts, codex-config.test.ts)
 * gedeckt.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApiServer, waitFor, type ApiServerHandle } from "../src/test-utils/e2e/api-server.js";

let server: ApiServerHandle;

beforeAll(async () => {
  server = await startApiServer();
  // Cursor signs in with the stored key; without it the run never starts.
  const res = await fetch(`${server.baseUrl}/api/secrets`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "CURSOR_API_KEY", value: "key_e2e_dummy" }),
  });
  expect([200, 201]).toContain(res.status);
}, 150_000);

afterAll(async () => {
  await server?.stop();
});

async function api<T>(path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.baseUrl}${path}`, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  return { status: res.status, body: (await res.json()) as T };
}

interface RunBody {
  run: { id: string; state: string; errorMessage: string | null };
}

async function logEntries(runId: string): Promise<string[]> {
  const { body } = await api<{ logs: Array<{ content: string }> }>(
    `/api/workflow-runs/${runId}/logs`,
  );
  return body.logs.map((l) => l.content);
}

async function settled(runId: string): Promise<RunBody["run"]> {
  return waitFor(
    async () => {
      const { body } = await api<RunBody>(`/api/workflow-runs/${runId}`);
      return ["completed", "failed"].includes(body.run.state) ? body.run : null;
    },
    { timeoutMs: 90_000, label: `run ${runId} settles` },
  );
}

describe("mcp transport validation e2e", () => {
  describe("create / patch validation against the real API server", () => {
    it("rejects headers without a url", async () => {
      const res = await api("/api/mcp-servers", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e-headers-no-url",
          headers: { "X-Token": "abc" },
        }),
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain("url");
    });

    it("rejects mixed transport fields (command + url)", async () => {
      const res = await api("/api/mcp-servers", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e-mixed",
          command: "node",
          url: "https://example.com/mcp",
        }),
      });
      expect(res.status).toBe(400);
    });

    it("rejects transport http without a url", async () => {
      const res = await api("/api/mcp-servers", {
        method: "POST",
        body: JSON.stringify({ name: "e2e-http-no-url", transport: "http" }),
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain("url");
    });

    it("rejects a url that is not a valid URL, and a non-http(s) scheme", async () => {
      for (const url of ["not a url at all", "ftp://example.com/mcp"]) {
        const res = await api("/api/mcp-servers", {
          method: "POST",
          body: JSON.stringify({ name: "e2e-bad-url", url }),
        });
        expect(res.status).toBe(400);
      }
    });

    it("creates an http server with a wss url", async () => {
      const res = await api<{ server: { id: string; transport: string | null } }>(
        "/api/mcp-servers",
        {
          method: "POST",
          body: JSON.stringify({
            name: "e2e-wss-ok",
            transport: "http",
            url: "wss://example.com/mcp",
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.server.transport).toBe("http");
      await api(`/api/mcp-servers/${res.body.server.id}`, { method: "DELETE" });
    });

    it("PATCH on a stdio server adding a url is rejected", async () => {
      const created = await api<{ server: { id: string } }>("/api/mcp-servers", {
        method: "POST",
        body: JSON.stringify({ name: "e2e-stdio-patch", command: "node", args: ["/opt/srv.js"] }),
      });
      expect(created.status).toBe(201);
      const id = created.body.server.id;

      const hybrid = await api(`/api/mcp-servers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ url: "https://example.com/mcp" }),
      });
      expect(hybrid.status).toBe(400);

      const switched = await api(`/api/mcp-servers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ transport: "http" }),
      });
      expect(switched.status).toBe(400);

      const badUrl = await api(`/api/mcp-servers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ url: "not a url" }),
      });
      expect(badUrl.status).toBe(400);

      await api(`/api/mcp-servers/${id}`, { method: "DELETE" });
    });

    it("PATCH removing an http server's url is rejected", async () => {
      const created = await api<{ server: { id: string } }>("/api/mcp-servers", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e-http-patch",
          transport: "http",
          url: "https://example.com/mcp",
        }),
      });
      expect(created.status).toBe(201);
      const id = created.body.server.id;
      const removed = await api(`/api/mcp-servers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ url: null }),
      });
      expect(removed.status).toBe(400);
      await api(`/api/mcp-servers/${id}`, { method: "DELETE" });
    });
  });

  describe("http server rendering per harness", () => {
    it("appears in claude .mcp.json", async () => {
      const created = await api("/api/mcp-servers", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e-wiki-http",
          transport: "http",
          url: "https://wiki.example.com/mcp",
          headers: { "X-Token": "wikidemotoken" },
        }),
      });
      expect(created.status).toBe(201);
      const job = await api<{ workflow: { id: string } }>("/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e claude mcp job",
          promptTemplate: "Look at [[mock:file:.mcp.json]]",
          agentRuntime: "claude-code",
        }),
      });
      expect(job.status).toBe(201);
      const started = await api<RunBody>(`/api/jobs/${job.body.workflow.id}/runs`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const run = await settled(started.body.run.id);
      expect(run.state).toBe("completed");
      const lines = await logEntries(run.id);
      const line = lines.find((l) => l.startsWith("file .mcp.json="));
      expect(line).toBeDefined();
      const mcp = JSON.parse(JSON.parse(line!.slice("file .mcp.json=".length)) as string) as {
        mcpServers: Record<
          string,
          { type?: string; url?: string; headers?: Record<string, string> }
        >;
      };
      expect(mcp.mcpServers["e2e-wiki-http"]).toMatchObject({
        type: "http",
        url: "https://wiki.example.com/mcp",
      });
    });

    it("is skipped for cursor and the skip warning reaches the server log", async () => {
      const job = await api<{ workflow: { id: string } }>("/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          name: "e2e cursor mcp job",
          promptTemplate: "[[mock:file:.cursor/mcp.json]]",
          agentRuntime: "cursor",
        }),
      });
      expect(job.status).toBe(201);
      const started = await api<RunBody>(`/api/jobs/${job.body.workflow.id}/runs`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      const run = await settled(started.body.run.id);
      if (run.state !== "completed") {
        const logs = await logEntries(run.id);
        throw new Error(
          `cursor run failed: ${run.errorMessage ?? "no errorMessage"}\n--- run logs ---\n${logs.join("\n")}`,
        );
      }
      const lines = await logEntries(run.id);
      const line = lines.find((l) => l.startsWith("file .cursor/mcp.json="));
      expect(line).toBeDefined();
      const cursor = JSON.parse(
        JSON.parse(line!.slice("file .cursor/mcp.json=".length)) as string,
      ) as {
        mcpServers: Record<string, unknown>;
      };
      // The http server has no command for Cursor: it must be absent.
      expect(cursor.mcpServers["e2e-wiki-http"]).toBeUndefined();

      // Render-time warn for Cursor: name + harness visible in the API log.
      await waitFor(
        async () => {
          return server.logs().includes("Skipping http MCP server") ? true : null;
        },
        { timeoutMs: 30_000, label: "cursor skip warning in server log" },
      );
      expect(server.logs()).toContain("Skipping http MCP server");
      expect(server.logs()).toContain("e2e-wiki-http");
      expect(server.logs()).toContain("for Cursor");
    });
  });
});
