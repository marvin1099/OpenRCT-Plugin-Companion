import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ConnectionSupervisor, retryDelay } from "../src/connection";
import { ProtocolClient } from "../src/protocol";
import { nodeSocketFactory } from "./mock-server";

const supervisors: ConnectionSupervisor[] = [];
const clients: ProtocolClient[] = [];

afterEach(() => {
  for (const supervisor of supervisors.splice(0)) supervisor.deactivate();
  for (const client of clients.splice(0)) client.disconnect();
});

test("uses a bounded exponential connection backoff", () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map(retryDelay),
    [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
  );
});

test("retries an absent helper only while the UI is active", async () => {
  const client = new ProtocolClient({
    port: 1,
    createSocket: nodeSocketFactory,
    connectTimeoutMs: 200,
    helloTimeoutMs: 200,
  });
  clients.push(client);
  const scheduled: number[] = [];
  const cleared: number[] = [];
  let nextTimer = 1;
  const supervisor = new ConnectionSupervisor(
    client,
    {
      setTimeout: (_callback, delay) => {
        scheduled.push(delay);
        return nextTimer++;
      },
      clearTimeout: (handle) => cleared.push(handle),
    },
    () => undefined,
  );
  supervisors.push(supervisor);

  supervisor.activate();
  await waitFor(() => scheduled.length > 0);
  assert.deepEqual(scheduled, [1_000]);

  supervisor.deactivate();
  assert.deepEqual(cleared, [1]);
});

function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (predicate()) resolve();
      else if (Date.now() - started > 1_000) reject(new Error("Timed out waiting for retry."));
      else setImmediate(check);
    };
    check();
  });
}
