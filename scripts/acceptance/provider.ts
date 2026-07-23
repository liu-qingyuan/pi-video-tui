import { appendFileSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { ACCEPTANCE_MODEL_ID, ACCEPTANCE_REPLY_TAIL } from "./scenarios.ts";

export type ProviderResponseMode = "plain" | "markdown" | "mixed";

export interface ProviderRequestRecord {
  requestId: string;
  latestUserText: string;
  responseMode: ProviderResponseMode;
}

export interface DeterministicProvider {
  baseUrl: string;
  requests: ProviderRequestRecord[];
  close(): Promise<void>;
}

export interface DeterministicProviderOptions {
  tracePath: string;
  responseMode: ProviderResponseMode;
  chunkDelayMs?: number;
  initialDelayMs?: number;
}

const CREATED_AT = 1_721_715_200;

export async function startDeterministicProvider(
  options: DeterministicProviderOptions,
): Promise<DeterministicProvider> {
  const requests: ProviderRequestRecord[] = [];
  const sockets = new Set<Socket>();
  const activeHandlers = new Set<Promise<void>>();
  let requestSequence = 0;
  const server = createServer((request, response) => {
    const handler = handleProviderRequest(
      request,
      response,
      options,
      requests,
      () => `acceptance-${++requestSequence}`,
    );
    activeHandlers.add(handler);
    void handler.then(
      () => activeHandlers.delete(handler),
      () => activeHandlers.delete(handler),
    );
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await listen(server);
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Acceptance provider did not bind a TCP port");
  }
  appendTrace(options.tracePath, { event: "listening", port: address.port, pid: process.pid });

  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
      await Promise.allSettled([...activeHandlers]);
      appendTrace(options.tracePath, { event: "closed" });
    },
  };
}

async function handleProviderRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: DeterministicProviderOptions,
  requests: ProviderRequestRecord[],
  nextRequestId: () => string,
): Promise<void> {
  try {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        object: "list",
        data: [{ id: ACCEPTANCE_MODEL_ID, object: "model", owned_by: "acceptance" }],
      }));
      return;
    }
    if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Not found" } }));
      return;
    }

    const payload = await readJsonRequest(request);
    if (payload.stream !== true) {
      throw new Error("Acceptance provider requires stream: true");
    }
    const requestId = nextRequestId();
    const latestUserText = latestUserMessage(payload.messages);
    const record: ProviderRequestRecord = {
      requestId,
      latestUserText,
      responseMode: options.responseMode,
    };
    requests.push(record);
    appendTrace(options.tracePath, { event: "request", ...record });

    response.writeHead(200, {
      "cache-control": "no-cache",
      connection: "keep-alive",
      "content-type": "text/event-stream; charset=utf-8",
    });
    writeChunk(response, requestId, { role: "assistant", content: "" }, null);

    await delay(options.initialDelayMs ?? (options.chunkDelayMs === 0 ? 0 : 150));
    const content = responseText(options.responseMode);
    const chunks = streamChunks(content);
    for (const delta of chunks) {
      if (response.destroyed) break;
      writeChunk(response, requestId, { content: delta }, null);
      await delay(options.chunkDelayMs ?? 20);
    }
    if (response.destroyed) {
      appendTrace(options.tracePath, { event: "response-aborted", requestId });
      return;
    }

    writeChunk(response, requestId, {}, "stop");
    response.write(`data: ${JSON.stringify({
      id: requestId,
      object: "chat.completion.chunk",
      created: CREATED_AT,
      model: ACCEPTANCE_MODEL_ID,
      choices: [],
      usage: {
        prompt_tokens: 16,
        completion_tokens: chunks.length,
        total_tokens: 16 + chunks.length,
      },
    })}\n\n`);
    response.end("data: [DONE]\n\n");
    appendTrace(options.tracePath, { event: "response-finished", requestId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    appendTrace(options.tracePath, { event: "error", message });
    if (!response.headersSent) {
      response.writeHead(400, { "content-type": "application/json" });
    }
    response.end(JSON.stringify({ error: { message } }));
  }
}

function responseText(mode: ProviderResponseMode): string {
  const plain = [
    "ACCEPTANCE_PLAIN_TEXT: submitted q input reached the deterministic provider.",
    Array.from({ length: 72 }, (_, index) => `stream-${String(index + 1).padStart(3, "0")}`).join(" "),
  ].join("\n\n");
  const markdown = [
    "## Acceptance markdown",
    "",
    "- streamed item one",
    "- streamed item two",
    "",
    "Normal **Markdown** rendering remains active.",
  ].join("\n");

  if (mode === "plain") return `${plain}\n\n${ACCEPTANCE_REPLY_TAIL}`;
  if (mode === "markdown") return `${markdown}\n\n${ACCEPTANCE_REPLY_TAIL}`;
  return `${plain}\n\n${markdown}\n\n${ACCEPTANCE_REPLY_TAIL}`;
}

function streamChunks(text: string): string[] {
  return text.split(/(\s+)/).filter((chunk) => chunk.length > 0);
}

function writeChunk(
  response: ServerResponse,
  id: string,
  delta: Record<string, string>,
  finishReason: "stop" | null,
): void {
  response.write(`data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created: CREATED_AT,
    model: ACCEPTANCE_MODEL_ID,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`);
}

async function readJsonRequest(request: IncomingMessage): Promise<{
  stream?: unknown;
  messages?: unknown;
}> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > 1024 * 1024) throw new Error("Provider request exceeded 1 MiB");
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
    stream?: unknown;
    messages?: unknown;
  };
}

function latestUserMessage(messages: unknown): string {
  if (!Array.isArray(messages)) return "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: unknown; content?: unknown };
    if (message?.role !== "user") continue;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return message.content
        .map((block) => {
          if (typeof block === "object" && block !== null && "text" in block) {
            const text = (block as { text?: unknown }).text;
            return typeof text === "string" ? text : "";
          }
          return "";
        })
        .join("");
    }
  }
  return "";
}

function appendTrace(path: string, event: Record<string, unknown>): void {
  appendFileSync(path, `${JSON.stringify({ time: Date.now(), ...event })}\n`, "utf8");
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
