import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { LLMProvider, ProviderDebugHooks, StreamEvent, StreamRequest } from "./types.js";

export class DebugProvider implements LLMProvider {
  private active: boolean;

  constructor(private readonly inner: LLMProvider, private readonly directory: string, enabled = false) {
    this.active = enabled;
  }

  get name(): LLMProvider["name"] { return this.inner.name; }
  get model(): string { return this.inner.model; }
  get enabled(): boolean { return this.active; }
  toggle(): boolean { this.active = !this.active; return this.active; }

  async *stream(request: StreamRequest): AsyncIterable<StreamEvent> {
    if (!this.active) {
      yield* this.inner.stream(request);
      return;
    }
    const id = randomUUID();
    const responseChunks: { receivedAt: string; payload: unknown }[] = [];
    let failure: string | undefined;
    const debug: ProviderDebugHooks = {
      onRequest: (body) => this.writeLog({
        debugType: "api",
        event: "request",
        requestId: id,
        timestamp: new Date().toISOString(),
        provider: this.inner.name,
        model: request.model ?? this.inner.model,
        body,
      }),
      onResponseChunk: (payload) => responseChunks.push({ receivedAt: new Date().toISOString(), payload }),
    };
    try {
      for await (const event of this.inner.stream({ ...request, debug })) {
        if (event.type === "error") failure = event.error.message;
        yield event;
      }
    } catch (error) {
      failure = error instanceof Error ? error.stack ?? error.message : String(error);
      throw error;
    } finally {
      this.writeLog({
        debugType: "api",
        event: "response",
        requestId: id,
        timestamp: new Date().toISOString(),
        provider: this.inner.name,
        model: request.model ?? this.inner.model,
        responseChunks,
        error: failure,
      });
    }
  }

  logToolEvent(event: "call" | "execution_start" | "result", details: Record<string, unknown>): void {
    if (!this.active) return;
    this.writeLog({ debugType: "tool", event, timestamp: new Date().toISOString(), ...details });
  }

  private writeLog(entry: unknown): void {
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const file = path.join(this.directory, "api.jsonl");
      fs.appendFileSync(file, JSON.stringify(entry) + "\n", { encoding: "utf8", mode: 0o600 });
      fs.chmodSync(file, 0o600);
    } catch (error) {
      console.error(`[debug] API 日志写入失败：${(error as Error).message}`);
    }
  }

}
