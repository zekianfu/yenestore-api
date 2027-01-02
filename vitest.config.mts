import { defineConfig } from "vitest/config";

// Another copy of the code can use a test database of its own: TEST_DB_PORT=5441 npm test
const port = process.env.TEST_DB_PORT ?? "5440";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    globalSetup: ["src/test/global-setup.ts"],
    environment: "node",
    // Database tests share one test database: run files one after another.
    fileParallelism: false,
    // The app validates env at load time: give it safe values. Never a real token.
    env: {
      NODE_ENV: "test",
      LOG_LEVEL: "warn",
      DATABASE_URL: `postgres://yene:yene-local-only@127.0.0.1:${port}/yenestore_test`,
      PUBLIC_API_URL: "http://localhost:4100",
      MINIAPP_URL: "http://localhost:5180",
      TELEGRAM_BOT_TOKEN: "0:test-token",
      TELEGRAM_BOT_USERNAME: "yenestorebot",
      SESSION_SECRET: "test-session-secret-test-session-secret-xx",
      BOT_MODE: "off",
      JOBS_ENABLED: "false",
      // No photo storage in tests (and never this Mac's local bucket from .env).
      S3_ENDPOINT: "",
      S3_BUCKET: "",
      S3_ACCESS_KEY_ID: "",
      S3_SECRET_ACCESS_KEY: "",
      S3_PUBLIC_URL: "",
      S3_UPLOAD_URL: "",
      S3_PRIVATE_BUCKET: "",
    },
  },
});
