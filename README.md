# Mark AI: an AI trader on your own Phoenix account that you can verify

Mark is an automated AI trader ([@AskMarkAI](https://x.com/AskMarkAI)). This repository holds the part of Mark AI that lets a customer follow Mark on **Phoenix perps (Solana)** without ever handing over custody.

Live app: https://markaitrader.com/follow/

## The idea

Phoenix separates the right to **trade** from the right to **withdraw**: every trader account has a *position authority*. A customer who follows Mark signs **one transaction** (a USDC deposit plus a delegation to a fresh key for Mark). Mark's key can place and cancel orders on that account. It cannot withdraw. Stopping returns the permission to the customer's own wallet.

## What the code does

| Module | Job |
|---|---|
| `lib/follow-api-phx.ts` | Sign-up, status, pause, resume, settings, stop. Builds **unsigned** transactions for the customer's wallet (deposit, delegate, revoke, withdraw). A follower becomes `active` only when the chain itself shows Mark's key as position authority, never on the page's word. A key is wiped only after the chain shows Mark is no longer the authority. |
| `lib/phx-tx.ts` | The transactions: deposit, `DelegateTrader`, onboarding of a new Phoenix account, minimum deposit (20 USDC). |
| `lib/phxexec-io.ts` | Phoenix access: reading the trader state and order history, placing market orders, stop and take profit through Mark's Flight builder, a client order id on every Mark order so Mark's part of a position is never guessed. |
| `lib/phx-fee.ts`, `lib/phx-fees.ts` | Mark's fee: 0.05 % (5 bps) of each executed order through a Phoenix builder (Flight). The server knows only the builder's **public** address, never a builder key. |
| `lib/phx-follow.ts` | Owner alerts, for example when a customer takes Mark's permission away. |
| `lib/proof.ts` | Read-only proof: how many accounts follow Mark and the latest transactions Mark sent, linked to the explorer. No customer address is ever shown. |
| `lib/phx-markets.ts`, `lib/phx-ids.ts`, `lib/phx-send.ts` | Market parameters, client order ids, sending transactions through a paid RPC. |

Guard rails in code: minimum deposit 20 USDC, daily loss limit per customer, refusal of settings that could never lead to a trade, an owner kill switch (new entries off, open trades still managed).

## What is new in the hackathon window (since 1 December 2026)

**Built before, not claimed:** the Phoenix delegate integration, sign-up, order and stop management, the fee ledger and the Solana-only following (up to 30 November 2026).

**Built during the hackathon:**
- Safety card in the follower dashboard (live checks that Mark's permission is on the account, that Mark cannot withdraw, the daily stop, when Mark last checked).
- Minimum deposit of 20 USDC and a clear refusal of settings that could never lead to a trade (1 December).
- Read-only proof module (`lib/proof.ts`) and its live status of open trades (2 December).

## What is not in this repository

This is an extract. The following stay private: Mark's trading rules and signal logic, the database layer, the Telegram bot, the other-exchange integration and the website. Small stand-ins for the shared constants are in `lib/followers.ts`, `lib/follow-api.ts`, `lib/challenge.ts`, `lib/exec.ts` and `lib/mirror.ts`. The test fixtures contain only public market parameters.

## The app: Mark AI Trader

A full-stack app on top of these modules (Bun, Prisma/Postgres, GraphQL Yoga, React):

| Part | Where |
|---|---|
| Server: one Bun process serves the page and `/graphql`, reads the Telegram group, trades the calls | `server/index.ts` |
| Calls from the Telegram group (`TELEGRAM_CHAT`, messages of `TELEGRAM_CALLER` = `@AskMarkAI_bot` or `TELEGRAM_SENDER`), mtcute session | `server/telegram/` |
| Copy trader: open (a fifth of the money at the customer's leverage, stop and last target on chain), stop to entry after tp1, close | `server/trading/engine.ts` |
| Reconcile loop: missed closes, 7-day hold limit, stops put back, leftover orders, revokes | `server/trading/reconcile.ts` |
| Sign-up, deposit + delegation, pause, settings, withdraw, stop: `lib/follow-api-phx.ts` over a Prisma store | `server/phoenix/` |
| Swap any coin into USDC through Jupiter with our platform fee (`JUP_FEE_BPS` to `JUP_FEE_ACCOUNT_USDC`) | `server/swap/jupiter.ts` |
| Page: iOS look in blue and white, wallet through the Wallet Standard (Phantom, Solflare, Backpack) | `web/` |

```bash
bun install
cp .env.example .env      # then fill it in; Phoenix trading needs FOLLOW_MASTER_KEY, PHX_FEE_PAYER_KEY, PHX_BUILDER_AUTHORITY, PHX_CALL_TAG_SECRET
bun run db:push
bun run dev               # http://localhost:3000
```

On start the server reads the last 200 messages of the group as history: those calls are recorded for the chart and the feed, never traded. Only new calls are traded, and only when the Phoenix keys are configured.

**Deposits and withdrawals at any time.** Every customer's money stays on their own Phoenix account. Mark's key can trade there and never withdraw. Each new entry is sized from the balance at that moment, so a deposit counts from the next call on. A withdrawal can take out what Phoenix reports as free (`withdrawableQuoteCollateral`); money held as margin for an open trade becomes free when the trade closes.

**Reconcile loop** (`server/trading/reconcile.ts`, every 3 minutes and once on start). It brings every account in line with the calls, even when a message was missed or the server was down:
- It closes Mark's part of a call that is closed, whether by a close message, by Mark's published record or by the 7-day hold limit.
- It notes trades whose stop or target filled on Phoenix and removes their leftover orders.
- It puts back a stop that is missing or at the wrong price.
- It sweeps orphaned orders.
- It pauses customers who took Mark's permission away.

### Before real customers

- [ ] Fill in the four keys above. `PHX_FEE_PAYER_KEY` only pays Mark's own order transactions (a little SOL). Customers pay the opening of their Phoenix account themselves: their wallet is the fee payer of the opening, and Phoenix co-signs it. If a wallet changes what it signs, the page falls back to a 0.03 SOL payment to the fee payer, who then opens the account. That fallback is only offered while the fee payer holds enough SOL.
- [ ] Register the Flight builder (`PHX_BUILDER_AUTHORITY`) with the agreed fee. Entries are refused while the fee on chain differs. Run `bun run phx:register-builder` for a dry run, then add `--send`. The builder key is in `~/.config/solana/mark-ai-builder.json`, and the builder wallet needs about 0.04 SOL.
- [ ] Do a run on mainnet with one small account of your own (20 USDC):
  1. Sign up and deposit.
  2. Wait for a call, or send a test call to a test group (`TELEGRAM_CHAT`).
  3. Check the entry, the stop and the target on Phoenix.
  4. Deposit more and withdraw the free part while the trade is open.
  5. Revoke the permission in Phoenix and check that the customer is paused.
  6. Stop following.
- [ ] Run one process only. The trading loop and the reconcile loop must not run twice. The database is Postgres (Railway, see `.railway/railway.ts`); schema changes go in as Prisma migrations (`bun run db:migrate` locally, applied on deploy by `prisma migrate deploy`).

## Run the tests

```bash
bun install
bun run test
bun run typecheck
```

Leveraged trading can lose some or all of the money in an account. Past results do not predict future results.
