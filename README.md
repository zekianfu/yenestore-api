# yenestore-api

The Yene Store server: shops, catalogue, orders, the @yenestorebot bot and the job runner.
Stack as in LENS: Hono, Drizzle + PostgreSQL 16, grammY, Node 22. The plan is in `../PLAN.md`.

## Run locally

```bash
cp .env.example .env          # then put a random SESSION_SECRET in it (openssl rand -hex 32)
npm install
npm run setup                 # starts PostgreSQL in Docker (127.0.0.1:5440), migrates, seeds Bole Mobile
npm run dev                   # http://localhost:4100
```

With `TELEGRAM_BOT_TOKEN=0:local-dev-only` and `BOT_MODE=off` nothing is sent to Telegram: bot
messages are written to the log instead.

## Checks

```bash
npm run check                 # typecheck + lint + tests (tests use the separate yenestore_test database)
npm run build
```

## How shop separation works

- Every shop-owned row has `shop_id`. Rows that point at each other use `(shop_id, id)` foreign keys,
  so the database refuses an order item of one shop pointing at another shop's product.
- In code, shop queries take a `ShopId` (made only from a resolved shop or a role check) and filter
  with `inShop()` (`src/db/scope.ts`).
- `src/routes/isolation.test.ts` tries to cross from one shop to another and must fail.

## Bot

- `BOT_MODE=webhook` in production (`POST /telegram/webhook`, checked against `TELEGRAM_WEBHOOK_SECRET`).
- `BOT_MODE=polling` for local phone tests only.
- Messages are queued in `outbox` in the same transaction as the order change and sent by the job runner
  (`src/jobs/runner.ts`), which also runs reminders, the 24-hour automatic cancel and the 2-hour stock hold.
