import {
  createServer,
  type Server,
  type Socket as NodeSocket,
  Socket,
} from "node:net";
import { readFileSync } from "node:fs";
import type { ProtocolRequest } from "../src/protocol";
import type { TcpSocket, SocketFactory } from "../src/protocol";

export interface MockReply {
  raw?: string;
  frames?: unknown[];
  chunks?: string[];
  close?: boolean;
}

export interface MockServerOptions {
  helloResponse?: unknown;
  reply?: (request: ProtocolRequest) => MockReply;
}

export class MockTcpServer {
  readonly requests: unknown[] = [];
  readonly helloRequests: unknown[] = [];
  readonly connections: NodeSocket[] = [];
  private readonly server: Server;
  private bufferBySocket = new Map<NodeSocket, string>();
  private portValue = 0;

  constructor(private readonly options: MockServerOptions = {}) {
    this.server = createServer((socket) => {
      this.connections.push(socket);
      this.bufferBySocket.set(socket, "");
      socket.on("data", (chunk) => this.onData(socket, chunk.toString("utf8")));
      socket.on("close", () => this.bufferBySocket.delete(socket));
    });
  }

  get port(): number {
    return this.portValue;
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.off("error", reject);
        const address = this.server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Mock server did not receive a TCP address."));
          return;
        }
        this.portValue = address.port;
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    for (const socket of this.connections) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  private onData(socket: NodeSocket, chunk: string): void {
    let buffer = (this.bufferBySocket.get(socket) ?? "") + chunk;
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }

      if (!isRecord(message)) {
        socket.destroy();
        return;
      }
      if (message.type === "hello") {
        this.helloRequests.push(message);
        const hello = this.options.helloResponse ?? fixture("hello-response.json");
        socket.write(`${JSON.stringify(hello)}\n`);
        continue;
      }

      this.requests.push(message);
      if (message.type !== "request") continue;
      const reply = this.options.reply?.(message as unknown as ProtocolRequest) ?? {
        frames: [
          {
            type: "response",
            id: message.id,
            protocol: "1.0.0",
            ok: true,
            result: {},
          },
        ],
      };
      if (reply.raw !== undefined) socket.write(reply.raw);
      else if (reply.chunks) {
        for (const part of reply.chunks) socket.write(part);
      } else if (reply.frames) {
        socket.write(reply.frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
      }
      if (reply.close) socket.end();
    }
    this.bufferBySocket.set(socket, buffer);
  }
}

export class NodeSocketAdapter implements TcpSocket {
  private readonly raw = new Socket();
  private listeners = new Map<Function, (...args: unknown[]) => void>();

  connect(port: number, host: string, callback: Function): this {
    this.raw.connect(port, host, () => callback());
    return this;
  }

  write(data: string): boolean {
    return this.raw.write(data);
  }

  end(data?: string): this {
    if (data === undefined) this.raw.end();
    else this.raw.end(data);
    return this;
  }

  destroy(error: object): this {
    this.raw.destroy(error instanceof Error ? error : undefined);
    return this;
  }

  on(event: "data", callback: (data: string) => void): this;
  on(event: "error", callback: (error: string) => void): this;
  on(event: "close", callback: (hadError: boolean) => void): this;
  on(
    event: "data" | "error" | "close",
    callback: ((data: string) => void) | ((error: string) => void) | ((hadError: boolean) => void),
  ): this {
    let listener: (...args: unknown[]) => void;
    if (event === "data") {
      listener = (chunk) => (callback as (data: string) => void)((chunk as Buffer).toString("utf8"));
    } else if (event === "error") {
      listener = (error) => (callback as (error: string) => void)((error as Error).message);
    } else {
      listener = (hadError) => (callback as (hadError: boolean) => void)(hadError as boolean);
    }
    this.listeners.set(callback, listener);
    this.raw.on(event, listener as never);
    return this;
  }

  off(event: "data", callback: (data: string) => void): this;
  off(event: "error", callback: (error: string) => void): this;
  off(event: "close", callback: (hadError: boolean) => void): this;
  off(
    event: "data" | "error" | "close",
    callback: ((data: string) => void) | ((error: string) => void) | ((hadError: boolean) => void),
  ): this {
    const listener = this.listeners.get(callback);
    if (listener) this.raw.off(event, listener as never);
    this.listeners.delete(callback);
    return this;
  }
}

export const nodeSocketFactory: SocketFactory = () => new NodeSocketAdapter();

export function fixture(name: string): unknown {
  const contents = readFixture(name);
  return JSON.parse(contents);
}

function readFixture(name: string): string {
  return readFileSync(
    new URL(`./fixtures/protocol/v1.0.0/${name}`, import.meta.url),
    "utf8",
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
