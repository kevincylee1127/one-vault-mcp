import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // Test-only fake values. No real credentials anywhere in the test suite.
        bindings: {
          GITHUB_TOKEN: "test-token-not-real",
          VAULT_REPO: "octo/test-vault",
          GITHUB_CLIENT_ID: "test-client-id",
          GITHUB_CLIENT_SECRET: "test-client-secret-for-hmac-derivation",
          ALLOWED_GITHUB_USER_IDS: "1001",
          ALLOWED_CLIENT_DOMAINS: "app.example",
          ENABLE_WRITES: "true",
          WRITE_CLIENTS: "https://app.example/oauth/client.json",
          ENABLE_DCR: "false",
        },
      },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
