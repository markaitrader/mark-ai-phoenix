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

## Run the tests

```bash
npm install
npm test
npm run typecheck
```

Leveraged trading can lose some or all of the money in an account. Past results do not predict future results.
