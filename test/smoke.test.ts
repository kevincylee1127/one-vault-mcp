import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

describe("smoke", () => {
  it("serves / and refuses unauthenticated /mcp", async () => {
    const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request("https://vault.example.workers.dev/"), env as never, ctx);
    expect(res.status).toBe(200);
    const mcp = await worker.fetch(new Request("https://vault.example.workers.dev/mcp", { method: "POST" }), env as never, ctx);
    expect(mcp.status).toBe(401);
  });
});
