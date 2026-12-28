import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

/** 校验托管 DSH 安装探测的 ACP initialize 响应。 */
const DSH_HANDSHAKE_REQUEST_ID = 1;

export type DshHandshakeParse =
  | { readonly ok: true; readonly protocolVersion: number }
  | { readonly ok: false; readonly reason: string };

const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const parseDshHandshakeResponse = (line: string, expectedId: number): DshHandshakeParse => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: "The handshake response is not JSON." };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "The handshake response is not a JSON-RPC object." };
  }
  const message = parsed as {
    readonly jsonrpc?: unknown;
    readonly id?: unknown;
    readonly result?: unknown;
    readonly error?: unknown;
  };
  if (message.jsonrpc !== "2.0") {
    return { ok: false, reason: "The handshake response is not JSON-RPC 2.0." };
  }
  if (message.id !== expectedId) {
    return { ok: false, reason: "The handshake response id does not match the request." };
  }
  if (message.error !== undefined) {
    return { ok: false, reason: "The handshake returned a JSON-RPC error." };
  }
  if (
    message.result === null ||
    typeof message.result !== "object" ||
    Array.isArray(message.result)
  ) {
    return { ok: false, reason: "The handshake response is missing a result object." };
  }
  const protocolVersion = (message.result as { readonly protocolVersion?: unknown })
    .protocolVersion;
  if (typeof protocolVersion !== "number" || !Number.isFinite(protocolVersion)) {
    return { ok: false, reason: "The handshake result is missing protocolVersion." };
  }
  return { ok: true, protocolVersion };
};

/** 启动 ACP 进程并校验 initialize 的 id 与 protocolVersion。 */
export const runDshAcpHandshake = Effect.fn("runDshAcpHandshake")(function* (input: {
  readonly nodePath: string;
  readonly cliEntry: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(input.nodePath, [input.cliEntry, "--profile", "acp"], {
      cwd: input.cwd,
      env: input.env,
      extendEnv: false,
      shell: false,
    }),
  );
  const payload = `${yield* encodeUnknownJson({
    jsonrpc: "2.0",
    id: DSH_HANDSHAKE_REQUEST_ID,
    method: "initialize",
    params: {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "t3-dsh-install", version: "0.0.0" },
    },
  })}\n`;
  yield* Stream.run(Stream.encodeText(Stream.make(payload)), child.stdin);
  const line = yield* child.stdout.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.filter((value) => value.trim() !== ""),
    Stream.runHead,
    Effect.timeout("30 seconds"),
  );
  if (line._tag === "None") {
    return yield* Effect.fail("The installed DeepSeek Harness CLI failed the ACP handshake.");
  }
  const parsed = parseDshHandshakeResponse(line.value, DSH_HANDSHAKE_REQUEST_ID);
  if (!parsed.ok) return yield* Effect.fail(parsed.reason);
  return parsed.protocolVersion;
}, Effect.scoped);
