import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubStorage } from "../src/github/storage";

describe("GitHubStorage default fetcher", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("never calls global fetch with the storage object as `this`", async () => {
    let seenThis: unknown = "unset";
    vi.stubGlobal("fetch", function (this: unknown) {
      seenThis = this;
      if (this instanceof GitHubStorage) throw new TypeError("Illegal invocation");
      return Promise.resolve(new Response("null", { status: 404 }));
    });
    const s = new GitHubStorage("tok", "octo/vault");
    await s.getFile("notes/x.md");
    expect(seenThis instanceof GitHubStorage).toBe(false);
  });
});
