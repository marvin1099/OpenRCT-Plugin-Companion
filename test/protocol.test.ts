import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ProtocolClient, ProtocolError, RemoteError } from "../src/protocol";
import { fixture, MockTcpServer, nodeSocketFactory } from "./mock-server";

const clients: ProtocolClient[] = [];
const servers: MockTcpServer[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
  for (const server of servers.splice(0)) await server.close();
});

test("offers v1.1 while preserving v1.0 fixture interoperability", async () => {
  const server = new MockTcpServer({
    reply: () => ({ frames: [fixture("search-response.json")] }),
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);

  await client.connect();
  const result = await client.request("plugins.search", {
    query: "park",
    limit: 10,
    refresh: false,
  });

  assert.deepEqual(client.negotiated, fixture("hello-response.json"));
  assert.deepEqual(server.helloRequests[0], {
    ...(fixture("hello-request.json") as Record<string, unknown>),
    protocols: ["1.1.0", "1.0.0"],
    client: { name: "OpenRCT-Plugin-Companion", version: "1.1.0" },
  });
  assert.deepEqual(server.requests[0], fixture("search-request.json"));
  assert.deepEqual(result, (fixture("search-response.json") as { result: unknown }).result);
});

test("requires an exact v1.0.0 negotiation", async () => {
  const server = new MockTcpServer({
    helloResponse: {
      type: "error",
      id: "hello-1",
      protocol: null,
      error: {
        code: "PROTOCOL_UNSUPPORTED",
        message: "No exact protocol version is supported.",
        retryable: false,
        supported_protocols: [],
      },
    },
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);

  await assert.rejects(client.connect(), /PROTOCOL_UNSUPPORTED/);
  assert.equal(client.connected, false);
  assert.equal(server.requests.length, 0);
});

test("buffers fragmented frames and reports informational progress", async () => {
  const server = new MockTcpServer({
    reply: (request) => {
      const progressFixture = fixture("progress.json") as Record<string, unknown>;
      const wire = [
        { ...progressFixture, id: request.id },
        {
          type: "response",
          id: request.id,
          protocol: "1.0.0",
          ok: true,
          result: { status: "done" },
        },
      ]
        .map((frame) => `${JSON.stringify(frame)}\n`)
        .join("");
      return { chunks: [wire.slice(0, 3), wire.slice(3, 18), wire.slice(18)] };
    },
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  const progress: string[] = [];

  await client.connect();
  const result = await client.request(
    "manager.status",
    {},
    (message) => progress.push(message),
  );

  assert.deepEqual(progress, ["Updating selected plugin"]);
  assert.deepEqual(result, { status: "done" });
});

test("rejects malformed response frames and closes the unusable connection", async () => {
  const server = new MockTcpServer({ reply: () => ({ raw: "{not-json}\n" }) });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  await assert.rejects(client.request("manager.status", {}), ProtocolError);
  assert.equal(client.connected, false);
});

test("rejects duplicate JSON member names instead of accepting ambiguous frames", async () => {
  const server = new MockTcpServer({
    reply: (request) => ({
      raw: `{"type":"response","id":"${request.id}","protocol":"1.0.0","ok":true,"ok":false,"result":{}}\n`,
    }),
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  await assert.rejects(client.request("manager.status", {}), /duplicate JSON member/i);
});

test("rejects response frames larger than the protocol limit", async () => {
  const server = new MockTcpServer({
    reply: (request) => ({
      raw: `${JSON.stringify({
        type: "response",
        id: request.id,
        protocol: "1.0.0",
        ok: true,
        result: { value: "x".repeat(1_048_600) },
      })}\n`,
    }),
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  await assert.rejects(client.request("manager.status", {}), /oversized/i);
  assert.equal(client.connected, false);
});

test("reports the frozen mutation-disabled response without pretending it ran", async () => {
  const disabled = fixture("mutation-disabled.json") as Record<string, unknown>;
  const server = new MockTcpServer({
    reply: (request) => ({
      frames: [{ ...disabled, id: request.id }],
    }),
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  await assert.rejects(
    client.request("plugins.install", {
      plugin_id: "parktools",
      selection_token: "selection-token-1",
      file_indices: [1],
    }),
    (error: unknown) => error instanceof RemoteError && error.code === "MUTATIONS_DISABLED",
  );
  assert.equal(server.requests.length, 1);
});

test("serializes concurrent calls rather than pipelining them", async () => {
  const server = new MockTcpServer();
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  await Promise.all([
    client.request("manager.status", {}),
    client.request("plugins.catalog", { limit: 1 }),
  ]);

  assert.deepEqual(
    server.requests.map((request) => (request as { operation: string }).operation),
    ["manager.status", "plugins.catalog"],
  );
});

test("starts a fresh negotiated connection after the per-connection request cap", async () => {
  const server = new MockTcpServer();
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  for (let request = 0; request < 33; request += 1) {
    await client.request("manager.status", {});
  }

  assert.equal(server.helloRequests.length, 2);
  assert.equal(server.requests.length, 33);
});

test("passes the exact ephemeral install selection token back with its selected indices", async () => {
  const optionsResponse = fixture("install-options-response.json") as Record<string, unknown>;
  const expectedInstall = fixture("install-request.json") as Record<string, unknown>;
  const server = new MockTcpServer({
    reply: (request) => {
      if (request.operation === "plugins.install_options") {
        return { frames: [{ ...optionsResponse, id: request.id }] };
      }
      return {
        frames: [
          {
            type: "response",
            id: request.id,
            protocol: "1.0.0",
            ok: true,
            result: { status: "installed" },
          },
        ],
      };
    },
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  const options = (await client.request("plugins.install_options", {
    plugin_id: "parktools",
    include_repository: false,
    refresh: false,
  })) as { selection_token: string; files: Array<{ index: number }> };
  assert.equal(options.selection_token, "selection-token-1");

  await assert.rejects(
    client.request("plugins.install", { plugin_id: "parktools", file_indices: [1] }),
    /Missing plugins\.install parameter: selection_token/,
  );
  await client.request("plugins.install", {
    plugin_id: "parktools",
    selection_token: options.selection_token,
    file_indices: [options.files[0].index],
  });

  const installRequest = server.requests[0] as Record<string, unknown>;
  const actualInstall = server.requests[1] as Record<string, unknown>;
  assert.equal(installRequest.operation, "plugins.install_options");
  assert.deepEqual(actualInstall, { ...expectedInstall, id: actualInstall.id });
});

test("does not automatically resend a mutating request after the connection drops", async () => {
  const server = new MockTcpServer({
    reply: () => ({ close: true }),
  });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port);
  await client.connect();

  await assert.rejects(
    client.request("plugins.remove", { plugin_id: "parktools" }),
    /outcome is unknown|may have completed/i,
  );
  assert.equal(server.requests.length, 1);
});

test("does not resend a mutating request after its response timeout", async () => {
  const server = new MockTcpServer({ reply: () => ({}) });
  servers.push(server);
  await server.listen();
  const client = createClient(server.port, 25);
  await client.connect();

  await assert.rejects(
    client.request("plugins.update", { plugin_id: "parktools" }),
    /outcome is unknown|may have completed/i,
  );
  assert.equal(server.requests.length, 1);
});

function createClient(port: number, requestTimeoutMs = 120_000): ProtocolClient {
  const client = new ProtocolClient({
    port,
    createSocket: nodeSocketFactory,
    requestTimeoutMs,
  });
  clients.push(client);
  return client;
}
