export const PROTOCOL_VERSION = "1.1.0";
export const LEGACY_PROTOCOL_VERSION = "1.0.0";
export const CLIENT_NAME = "OpenRCT-Plugin-Companion";
export const CLIENT_VERSION = "1.1.0";
export const DEFAULT_PORT = 39771;
export const MAX_REQUEST_BYTES = 65_536;
export const MAX_RESPONSE_BYTES = 1_048_576;
export const MAX_REQUESTS_PER_CONNECTION = 32;

export const OPERATIONS = [
  "manager.status",
  "plugins.search",
  "plugins.catalog",
  "plugins.installed",
  "plugins.doctor",
  "plugins.install_options",
  "plugins.install",
  "plugins.update",
  "plugins.remove",
  "companion.ensure",
] as const;

export type Operation = (typeof OPERATIONS)[number];
export type RequestParams = Record<string, unknown>;

export interface ProtocolRequest {
  type: "request";
  id: string;
  protocol: typeof PROTOCOL_VERSION | typeof LEGACY_PROTOCOL_VERSION;
  operation: Operation;
  params: RequestParams;
}

export interface NegotiatedServer {
  type: "hello";
  id: "hello-1";
  protocol: typeof PROTOCOL_VERSION | typeof LEGACY_PROTOCOL_VERSION;
  server: { name: "OpenRCT-Plugin-Manager"; version: string };
  capabilities: {
    operations: Operation[];
    mutations_enabled: boolean;
  };
}

export interface TcpSocket {
  connect(port: number, host: string, callback: Function): this;
  write(data: string): boolean;
  end(data?: string): this;
  destroy(error: object): this;
  on(event: "data", callback: (data: string) => void): this;
  on(event: "error", callback: (error: string) => void): this;
  on(event: "close", callback: (hadError: boolean) => void): this;
  off(event: "data", callback: (data: string) => void): this;
  off(event: "error", callback: (error: string) => void): this;
  off(event: "close", callback: (hadError: boolean) => void): this;
}

export type SocketFactory = () => TcpSocket;

export interface TimerApi {
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(handle: number): void;
}

export interface ProtocolClientOptions {
  /** The only configurable endpoint value. The host is always 127.0.0.1. */
  port: number;
  createSocket: SocketFactory;
  timers?: TimerApi;
  connectTimeoutMs?: number;
  helloTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export type ProgressHandler = (message: string) => void;
export type ConnectionStateListener = (connected: boolean) => void;

interface PendingRequest {
  id: string;
  operation: Operation;
  onProgress?: ProgressHandler;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: number;
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

export class RemoteError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable: boolean) {
    super(`${code}: ${message}`);
    this.name = "RemoteError";
    this.code = code;
    this.retryable = retryable;
  }
}

export class ConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectionError";
  }
}

export class MutationOutcomeUnknownError extends ConnectionError {
  readonly operation: Operation;

  constructor(operation: Operation, reason: string) {
    super(
      `${operation} outcome is unknown because the connection ended before a terminal response. ` +
        `It was not retried. Refresh installed/health information before deciding what to do next. ${reason}`,
    );
    this.name = "MutationOutcomeUnknownError";
    this.operation = operation;
  }
}

const MUTATING_OPERATIONS = new Set<Operation>([
  "plugins.install",
  "plugins.update",
  "plugins.remove",
  "companion.ensure",
]);

const defaultTimers: TimerApi = {
  setTimeout: (callback, delayMs) =>
    globalThis.setTimeout(callback, delayMs) as unknown as number,
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as unknown as ReturnType<typeof globalThis.setTimeout>),
};

export class ProtocolClient {
  readonly port: number;
  negotiated: NegotiatedServer | null = null;
  connected = false;

  private readonly socketFactory: SocketFactory;
  private readonly timers: TimerApi;
  private readonly connectTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stateListeners = new Set<ConnectionStateListener>();
  private readonly socketListeners = new WeakMap<
    TcpSocket,
    {
      data: (data: string) => void;
      error: (error: string) => void;
      close: (hadError: boolean) => void;
    }
  >();
  private socket: TcpSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private connectResolve: (() => void) | null = null;
  private connectReject: ((error: Error) => void) | null = null;
  private connectTimer: number | null = null;
  private helloTimer: number | null = null;
  private pending: PendingRequest | null = null;
  private partialFrame = "";
  private partialFrameBytes = 0;
  private connectionGeneration = 0;
  private requestCount = 0;
  private nextRequestId = 1;
  private requestQueue: Promise<void> = Promise.resolve();
  private explicitlyClosing = false;

  constructor(options: ProtocolClientOptions) {
    this.port = validatePort(options.port);
    this.socketFactory = options.createSocket;
    this.timers = options.timers ?? defaultTimers;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 2_000;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 5_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  addConnectionStateListener(listener: ConnectionStateListener): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  connect(): Promise<void> {
    if (this.connected) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    this.explicitlyClosing = false;
    this.resetFrameState();
    const generation = ++this.connectionGeneration;
    const socket = this.socketFactory();
    this.socket = socket;

    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.connectResolve = resolve;
      this.connectReject = reject;
      this.connectTimer = this.timers.setTimeout(() => {
        this.failConnection(new ConnectionError("The localhost connection timed out."));
      }, this.connectTimeoutMs);

      const onData = (data: string) => {
        if (generation === this.connectionGeneration) this.receive(data);
      };
      const onError = (message: string) => {
        if (generation === this.connectionGeneration) {
          this.failConnection(new ConnectionError(`Could not reach the manager: ${message}`));
        }
      };
      const onClose = (hadError: boolean) => {
        if (generation !== this.connectionGeneration || this.explicitlyClosing) return;
        const reason = hadError ? "The manager connection closed with an error." : "The manager connection closed.";
        this.failConnection(new ConnectionError(reason));
      };
      this.socketListeners.set(socket, { data: onData, error: onError, close: onClose });
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);

      try {
        socket.connect(this.port, "127.0.0.1", () => {
          if (generation !== this.connectionGeneration || this.socket !== socket) return;
          this.clearConnectTimer();
          this.helloTimer = this.timers.setTimeout(() => {
            this.failConnection(new ConnectionError("The manager did not complete protocol negotiation in time."));
          }, this.helloTimeoutMs);
          try {
            this.writeFrame({
              type: "hello",
              id: "hello-1",
              protocols: [PROTOCOL_VERSION, LEGACY_PROTOCOL_VERSION],
              client: { name: CLIENT_NAME, version: CLIENT_VERSION },
            });
          } catch (error) {
            this.failConnection(asError(error, "Could not send protocol negotiation."));
          }
        });
      } catch (error) {
        this.failConnection(asError(error, "The localhost connection could not be started."));
      }
    });

    return this.connectPromise;
  }

  request(
    operation: Operation,
    params: RequestParams,
    onProgress?: ProgressHandler,
  ): Promise<unknown> {
    const result = this.requestQueue.then(() =>
      this.requestOnce(operation, params, onProgress),
    );
    this.requestQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  disconnect(): void {
    this.explicitlyClosing = true;
    this.connectionGeneration += 1;
    this.clearConnectTimer();
    this.clearHelloTimer();
    const disconnectError = new ConnectionError("The companion window was closed.");
    this.rejectPending(
      this.pending
        ? this.requestFailure(this.pending.operation, disconnectError)
        : disconnectError,
    );
    const socket = this.socket;
    this.socket = null;
    this.negotiated = null;
    this.setConnected(false);
    this.rejectConnect(new ConnectionError("The companion window was closed."));
    this.cleanupSocket(socket);
    this.resetFrameState();
  }

  private async requestOnce(
    operation: Operation,
    params: RequestParams,
    onProgress?: ProgressHandler,
  ): Promise<unknown> {
    if (!OPERATIONS.includes(operation)) {
      throw new TypeError("The requested operation is not part of protocol v1.0.0.");
    }
    validateParams(operation, params);
    if (!this.connected || !this.socket) throw new ConnectionError("The manager is not connected.");
    if (this.requestCount >= MAX_REQUESTS_PER_CONNECTION) {
      // Start a fresh session before sending this new request. No prior request is replayed.
      this.disconnect();
      await this.connect();
    }
    if (this.pending) {
      throw new ConnectionError("A request is already in progress.");
    }

    const id = `r-${this.nextRequestId++}`;
    const request: ProtocolRequest = {
      type: "request",
      id,
      protocol: this.negotiated?.protocol ?? PROTOCOL_VERSION,
      operation,
      params,
    };
    const wire = `${JSON.stringify(request)}\n`;
    if (utf8ByteLength(wire) > MAX_REQUEST_BYTES) {
      throw new ProtocolError("The request exceeds the 65,536-byte protocol limit.");
    }

    return new Promise<unknown>((resolve, reject) => {
      const timeout = this.timers.setTimeout(() => {
        this.failConnection(
          new ConnectionError("The manager did not send a terminal response within 120 seconds."),
        );
      }, this.requestTimeoutMs);
      this.pending = { id, operation, onProgress, resolve, reject, timeout };
      try {
        this.socket?.write(wire);
      } catch (error) {
        this.failConnection(asError(error, "The request could not be sent."));
      }
    });
  }

  private receive(data: string): void {
    try {
      let segmentStart = 0;
      for (let index = 0; index < data.length; index += 1) {
        if (data.charAt(index) !== "\n") continue;
        const segment = data.slice(segmentStart, index);
        this.partialFrameBytes += utf8ByteLength(segment) + 1;
        this.ensureFrameWithinLimit();
        this.partialFrame += segment;
        const line = this.partialFrame;
        this.resetFrameState();
        if (hasDuplicateJsonKeys(line)) {
          throw new ProtocolError("The manager sent duplicate JSON member names.");
        }
        this.handleFrame(JSON.parse(line));
        if (!this.socket) return;
        segmentStart = index + 1;
      }
      if (segmentStart < data.length) {
        const segment = data.slice(segmentStart);
        this.partialFrameBytes += utf8ByteLength(segment);
        this.ensureFrameWithinLimit();
        this.partialFrame += segment;
      }
    } catch (error) {
      const message = error instanceof ProtocolError ? error.message : "The manager sent malformed JSON.";
      this.failConnection(new ProtocolError(message));
    }
  }

  private ensureFrameWithinLimit(): void {
    if (this.partialFrameBytes > MAX_RESPONSE_BYTES) {
      throw new ProtocolError("The manager sent an oversized response frame.");
    }
  }

  private handleFrame(frame: unknown): void {
    if (!isRecord(frame)) {
      throw new ProtocolError("The manager sent an invalid protocol frame.");
    }

    if (!this.connected) {
      this.handleHelloFrame(frame);
      return;
    }

    const pending = this.pending;
    if (!pending) throw new ProtocolError("The manager sent a frame when no request was pending.");
    if (frame.id !== pending.id) throw new ProtocolError("The manager replied with an unexpected request ID.");
    if (frame.protocol !== this.negotiated?.protocol) throw new ProtocolError("The manager replied with a mismatched protocol version.");

    if (frame.type === "progress") {
      if (frame.stage !== "working" || typeof frame.message !== "string" || frame.message.length > 256) {
        throw new ProtocolError("The manager sent an invalid progress frame.");
      }
      try {
        pending.onProgress?.(frame.message);
      } catch {
        // Progress callbacks are presentation-only and cannot invalidate the protocol stream.
      }
      return;
    }

    if (frame.type !== "response" || typeof frame.ok !== "boolean") {
      throw new ProtocolError("The manager sent an invalid terminal response.");
    }
    if (frame.ok) {
      if (!isRecord(frame.result)) {
        throw new ProtocolError("The manager response result must be a JSON object.");
      }
      this.clearRequestTimer(pending);
      this.pending = null;
      this.requestCount += 1;
      pending.resolve(frame.result);
      return;
    }

    if (
      !isRecord(frame.error) ||
      typeof frame.error.code !== "string" ||
      typeof frame.error.message !== "string" ||
      frame.error.message.length > 512 ||
      typeof frame.error.retryable !== "boolean"
    ) {
      throw new ProtocolError("The manager sent an invalid error response.");
    }
    this.clearRequestTimer(pending);
    this.pending = null;
    this.requestCount += 1;
    pending.reject(new RemoteError(frame.error.code, frame.error.message, frame.error.retryable));
  }

  private handleHelloFrame(frame: Record<string, unknown>): void {
    if (frame.id !== "hello-1") throw new ProtocolError("The manager replied with an unexpected hello ID.");
    if (frame.type === "error") {
      const remote = isRecord(frame.error) ? frame.error : {};
      const code = typeof remote.code === "string" ? remote.code : "PROTOCOL_ERROR";
      const message = typeof remote.message === "string" ? remote.message : "Protocol negotiation failed.";
      this.failConnection(new ProtocolError(`${code}: ${message}`));
      return;
    }
    if (
      frame.type !== "hello" ||
      (frame.protocol !== PROTOCOL_VERSION && frame.protocol !== LEGACY_PROTOCOL_VERSION) ||
      !isRecord(frame.server) ||
      frame.server.name !== "OpenRCT-Plugin-Manager" ||
      typeof frame.server.version !== "string" ||
      !isRecord(frame.capabilities) ||
      !Array.isArray(frame.capabilities.operations) ||
      typeof frame.capabilities.mutations_enabled !== "boolean"
    ) {
      throw new ProtocolError("The manager did not negotiate a supported protocol version.");
    }

    const operations = frame.capabilities.operations;
    if (operations.some((operation) => typeof operation !== "string")) {
      throw new ProtocolError("The manager advertised invalid capabilities.");
    }
    this.negotiated = frame as unknown as NegotiatedServer;
    this.requestCount = 0;
    this.clearHelloTimer();
    this.resolveConnect();
    this.setConnected(true);
  }

  private failConnection(error: Error): void {
    const socket = this.socket;
    this.connectionGeneration += 1;
    this.socket = null;
    this.negotiated = null;
    this.clearConnectTimer();
    this.clearHelloTimer();
    this.setConnected(false);
    this.rejectConnect(error);
    this.rejectPending(
      this.pending ? this.requestFailure(this.pending.operation, error) : error,
    );
    this.cleanupSocket(socket);
    this.resetFrameState();
  }

  private requestFailure(operation: Operation, error: Error): Error {
    return MUTATING_OPERATIONS.has(operation)
      ? new MutationOutcomeUnknownError(operation, error.message)
      : error;
  }

  private writeFrame(frame: object): void {
    const wire = `${JSON.stringify(frame)}\n`;
    if (utf8ByteLength(wire) > MAX_REQUEST_BYTES) {
      throw new ProtocolError("The hello frame exceeds the request size limit.");
    }
    this.socket?.write(wire);
  }

  private rejectPending(error: Error): void {
    const pending = this.pending;
    if (!pending) return;
    this.clearRequestTimer(pending);
    this.pending = null;
    pending.reject(error);
  }

  private resolveConnect(): void {
    this.clearConnectTimer();
    const resolve = this.connectResolve;
    this.clearConnectCallbacks();
    resolve?.();
  }

  private rejectConnect(error: Error): void {
    const reject = this.connectReject;
    this.clearConnectCallbacks();
    reject?.(error);
  }

  private clearConnectCallbacks(): void {
    this.connectResolve = null;
    this.connectReject = null;
    this.connectPromise = null;
  }

  private clearConnectTimer(): void {
    if (this.connectTimer === null) return;
    this.timers.clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private clearHelloTimer(): void {
    if (this.helloTimer === null) return;
    this.timers.clearTimeout(this.helloTimer);
    this.helloTimer = null;
  }

  private clearRequestTimer(pending: PendingRequest): void {
    this.timers.clearTimeout(pending.timeout);
  }

  private cleanupSocket(socket: TcpSocket | null): void {
    if (!socket) return;
    const listeners = this.socketListeners.get(socket);
    if (listeners) {
      socket.off("data", listeners.data);
      socket.off("error", listeners.error);
      socket.off("close", listeners.close);
      this.socketListeners.delete(socket);
    }
    try {
      socket.end();
    } catch {
      try {
        socket.destroy({});
      } catch {
        // A failed/closed socket is already unusable.
      }
    }
  }

  private resetFrameState(): void {
    this.partialFrame = "";
    this.partialFrameBytes = 0;
  }

  private setConnected(connected: boolean): void {
    if (this.connected === connected) return;
    this.connected = connected;
    this.notifyState(connected);
  }

  private notifyState(connected: boolean): void {
    for (const listener of this.stateListeners) {
      try {
        listener(connected);
      } catch {
        // Observers cannot interrupt socket teardown or protocol handling.
      }
    }
  }
}

export function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError("Port must be an integer from 1 to 65535.");
  }
  return port;
}

export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function validateParams(operation: Operation, value: RequestParams): void {
  if (!isRecord(value)) throw new TypeError("Operation params must be a JSON object.");
  const keys = Object.keys(value);
  const allow = (allowed: string[], required: string[] = []) => {
    for (const key of keys) {
      if (!allowed.includes(key)) throw new TypeError(`Unexpected ${operation} parameter: ${key}.`);
    }
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        throw new TypeError(`Missing ${operation} parameter: ${key}.`);
      }
    }
  };
  const pluginId = (id: unknown) =>
    typeof id === "string" && id.length >= 1 && id.length <= 128;
  const optionalBoolean = (key: string) => {
    if (value[key] !== undefined && typeof value[key] !== "boolean") {
      throw new TypeError(`${operation}.${key} must be a boolean.`);
    }
  };

  switch (operation) {
    case "manager.status":
    case "plugins.installed":
    case "plugins.doctor":
      allow([]);
      return;
    case "plugins.search":
      allow(["query", "limit", "refresh"]);
      if (value.query !== undefined && (typeof value.query !== "string" || value.query.length > 256)) {
        throw new TypeError("plugins.search.query must be a string no longer than 256 characters.");
      }
      validateLimit(value.limit, operation);
      optionalBoolean("refresh");
      return;
    case "plugins.catalog":
      allow(["limit", "refresh"]);
      validateLimit(value.limit, operation);
      optionalBoolean("refresh");
      return;
    case "plugins.install_options":
      allow(["plugin_id", "include_repository", "refresh"], ["plugin_id"]);
      if (!pluginId(value.plugin_id)) throw new TypeError("plugin_id must contain 1 to 128 characters.");
      optionalBoolean("include_repository");
      optionalBoolean("refresh");
      return;
    case "plugins.install":
      allow(["plugin_id", "selection_token", "file_indices"], ["plugin_id", "selection_token", "file_indices"]);
      if (!pluginId(value.plugin_id)) throw new TypeError("plugin_id must contain 1 to 128 characters.");
      if (
        typeof value.selection_token !== "string" ||
        value.selection_token.length < 1 ||
        value.selection_token.length > 64 ||
        !/^[A-Za-z0-9_-]+$/.test(value.selection_token)
      ) {
        throw new TypeError("selection_token must match the v1.0.0 opaque token format.");
      }
      if (
        !Array.isArray(value.file_indices) ||
        value.file_indices.length < 1 ||
        value.file_indices.length > 500 ||
        value.file_indices.some((index) => !Number.isInteger(index) || index < 1 || index > 500) ||
        new Set(value.file_indices).size !== value.file_indices.length
      ) {
        throw new TypeError("file_indices must contain 1 to 500 unique indices in the range 1 to 500.");
      }
      return;
    case "plugins.update":
      allow(["plugin_id", "refresh"]);
      if (value.plugin_id !== undefined && value.plugin_id !== null && !pluginId(value.plugin_id)) {
        throw new TypeError("plugin_id must be omitted, null, or contain 1 to 128 characters.");
      }
      optionalBoolean("refresh");
      return;
    case "plugins.remove":
      allow(["plugin_id"], ["plugin_id"]);
      if (!pluginId(value.plugin_id)) throw new TypeError("plugin_id must contain 1 to 128 characters.");
      return;
    case "companion.ensure":
      allow(["refresh"]);
      optionalBoolean("refresh");
      return;
  }
}

function validateLimit(value: unknown, operation: Operation): void {
  if (value !== undefined && (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 50)) {
    throw new TypeError(`${operation}.limit must be an integer from 1 to 50.`);
  }
}

function hasDuplicateJsonKeys(text: string): boolean {
  const stack: Array<{ kind: "object"; keys: Set<string>; expectKey: boolean } | { kind: "array" }> = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char === '"') {
      const start = i;
      i += 1;
      while (i < text.length) {
        if (text.charAt(i) === "\\") i += 2;
        else if (text.charAt(i) === '"') break;
        else i += 1;
      }
      const current = stack[stack.length - 1];
      if (current?.kind === "object" && current.expectKey) {
        const key = JSON.parse(text.slice(start, i + 1)) as string;
        if (current.keys.has(key)) return true;
        current.keys.add(key);
        current.expectKey = false;
      }
      continue;
    }
    if (char === "{") stack.push({ kind: "object", keys: new Set<string>(), expectKey: true });
    else if (char === "[") stack.push({ kind: "array" });
    else if (char === "}" || char === "]") stack.pop();
    else if (char === ",") {
      const current = stack[stack.length - 1];
      if (current?.kind === "object") current.expectKey = true;
    }
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error;
  return new ConnectionError(typeof error === "string" ? error : fallback);
}
