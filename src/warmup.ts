import { preloadSchemas } from "@modelcontextprotocol/server";
import { toJSONSchema } from "zod";
import { S } from "./mcp";
import { APPROVE_WRITE_INPUT, CONNECTION_INPUT } from "./perm/tools";

/**
 * Runs once at module scope, when Cloudflare starts a fresh isolate.
 *
 * Workers Free allows 10 ms CPU per request, and module evaluation is not
 * billed to a request. The MCP SDK and zod build their schemas lazily, so
 * without this the first request in every fresh isolate pays that cost
 * (measured live on 2026-12-09: 13–43 ms on first requests, 3–5 ms warm).
 * The SDK documents preloadSchemas() for exactly this case.
 *
 * Pure computation only: no I/O, streams, timers or randomness (not allowed
 * at module scope on Workers; even `new Request(..., { body })` is refused, so
 * a full dummy request cannot be run here). Any failure is ignored: requests
 * still work, they just pay the lazy cost again.
 */
export function warmUp(): boolean {
  try {
    preloadSchemas();
    for (const schema of [...Object.values(S), CONNECTION_INPUT, APPROVE_WRITE_INPUT]) {
      toJSONSchema(schema);
      schema.safeParse({});
    }
    return true;
  } catch {
    // Ignore: warm-up is an optimisation only.
    return false;
  }
}

