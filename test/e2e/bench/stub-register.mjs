// Node loader hook: map `cloudflare:workers` to a stub so the wrangler bundle runs in Node (bench only).
import { register } from "node:module";
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec === "cloudflare:workers") return { url: "data:text/javascript,export class WorkerEntrypoint { constructor(ctx, env){this.ctx=ctx;this.env=env;} }", shortCircuit: true };
  return next(spec, ctx);
}`));
