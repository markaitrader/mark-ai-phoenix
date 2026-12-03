/** A small GraphQL client: one POST per operation, errors as thrown messages the page can show as they are. */
export type Auth = { ts: number; signature: string; op?: string };

export class ApiError extends Error {
  constructor(message: string, public status?: number) { super(message); }
}

export async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const r = await fetch("/graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
  const body = (await r.json().catch(() => null)) as { data?: T; errors?: { message: string; extensions?: { status?: number } }[] } | null;
  if (body?.errors?.length) throw new ApiError(body.errors[0]!.message, body.errors[0]!.extensions?.status);
  if (!r.ok || !body?.data) throw new ApiError("The server did not answer. Please try again.");
  return body.data;
}

export type Range = "D1" | "W1" | "M1" | "ALL";
export type Performance = { valueUsd: number; pnlUsd: number; pnlPct: number; since: number | null; exposureUsd: number; exposureX: number; openCount: number; source: string; points: { t: number; v: number }[] };
export type CallView = { id: number; symbol: string; side: string; entry: number; stop: number; tp1: number | null; tp2: number | null; tp3: number | null; hitIdx: number; status: string; openedAt: number; closedAt: number | null; closePx: number | null; markPx: number | null; pnlPct: number | null };
export type Feed = { locked: boolean; until: number | null; priceUsdc: number; open: CallView[]; latest: CallView[]; openCount: number; latestCount: number };
export type Token = { mint: string; symbol: string; name: string; icon: string | null; decimals: number; amount: string; uiAmount: number; usdValue: number | null; isUsdc: boolean };
export type SwapQuote = { inAmount: string; outAmount: string; outUsdc: number; minOutUsdc: number; feeUsdc: number; feeBps: number; priceImpactPct: number; route: string };
export type Activity = { id: number; callId: number; symbol: string; side: string; action: string; size: number | null; price: number | null; pnlUsd: number | null; note: string | null; at: number };
export type Config = {
  open?: boolean; network?: string; consentVersion?: string; consentPoints?: { key: string; text: string }[]; tradeFeePct?: number; minDepositUsdc?: number;
  leverages?: number[]; defaultLeverage?: number; minLossByLeverage?: Record<string, number>; bounds?: { sharePct: [number, number]; maxDailyLossPct: [number, number] };
  rules: { marginFrac: number; leverage: number; maxOpen: number; stopPct: number; tpPcts: number[] }; swapFeeBps: number; passUsdc: number;
  social: { x: string; telegram?: string }; ready: Record<string, boolean>;
};
/** What follower(…) answers (lib/follow-api-phx.ts phxStatus), the fields the page uses. */
export type FollowerStatus = {
  following: boolean; status?: string; sharePct?: number; maxDailyLossPct?: number; leverage?: number; markKey?: string; permission?: "mark" | "none" | "other" | null;
  warnings?: string[]; lastNote?: string | null; lastRunAt?: string | null; accountValueUsd?: number | null; trades?: { callId: number; coin: string; side: string; size: number; entry: number; stop: number | null; takeProfit: number | null }[] | null;
  walletUsdc?: string | null; invited?: boolean; stopping?: boolean; stoppingText?: string; pending?: { markKey: string; createdAt: string } | null; lastError?: string | null;
  /** free to withdraw now / held as margin for open trades (null: Phoenix not readable) */
  withdrawableUsd?: number | null; marginUsd?: number | null;
};
/** What start / opening / stop / withdraw / deposit answer: transactions for the wallet, maybe a payment first, maybe a text. */
export type TxAnswer = { txs?: string[]; kinds?: string[]; pay?: { tx: string; lamports: number; to: string }; opening?: { tx: string }; text?: string; finished?: boolean; retry?: boolean; ok?: boolean; amountUsdc?: string };

const CALL = "id symbol side entry stop tp1 tp2 tp3 hitIdx status openedAt closedAt closePx markPx pnlPct";
const FEED = `locked until priceUsdc openCount latestCount open { ${CALL} } latest { ${CALL} }`;
const AUTH = "$account: String!, $auth: AuthInput!";

export const api = {
  config: () => gql<{ config: Config }>("{ config }").then((d) => d.config),
  performance: (range: Range) => gql<{ performance: Performance }>(`query($r: Range!) { performance(range: $r) { valueUsd pnlUsd pnlPct since exposureUsd exposureX openCount source points { t v } } }`, { r: range }).then((d) => d.performance),
  feed: (account?: string, auth?: Auth) => gql<{ feed: Feed }>(`query($a: String, $auth: AuthInput) { feed(account: $a, auth: $auth) { ${FEED} } }`, { a: account, auth }).then((d) => d.feed),
  authMessage: (v: { op: string; account: string; ts: number; amountUsdc?: string; sharePct?: number; leverage?: number; riskAck?: boolean; maxDailyLossPct?: number }) =>
    gql<{ authMessage: string }>(`query($op: String!, $account: String!, $ts: Float!, $amountUsdc: String, $sharePct: Int, $leverage: Int, $riskAck: Boolean, $maxDailyLossPct: Int) { authMessage(op: $op, account: $account, ts: $ts, amountUsdc: $amountUsdc, sharePct: $sharePct, leverage: $leverage, riskAck: $riskAck, maxDailyLossPct: $maxDailyLossPct) }`, v).then((d) => d.authMessage),
  follower: (account: string, auth: Auth) => gql<{ follower: FollowerStatus }>(`query(${AUTH}) { follower(account: $account, auth: $auth) }`, { account, auth }).then((d) => d.follower),
  walletTokens: (account: string) => gql<{ walletTokens: Token[] }>(`query($a: String!) { walletTokens(account: $a) { mint symbol name icon decimals amount uiAmount usdValue isUsdc } }`, { a: account }).then((d) => d.walletTokens),
  swapQuote: (inputMint: string, amount: string) => gql<{ swapQuote: SwapQuote }>(`query($m: String!, $a: String!) { swapQuote(inputMint: $m, amount: $a) { inAmount outAmount outUsdc minOutUsdc feeUsdc feeBps priceImpactPct route } }`, { m: inputMint, a: amount }).then((d) => d.swapQuote),
  activity: (account: string, auth: Auth) => gql<{ activity: Activity[] }>(`query(${AUTH}) { activity(account: $account, auth: $auth) { id callId symbol side action size price pnlUsd note at } }`, { account, auth }).then((d) => d.activity),

  startFollow: (v: { account: string; auth: Auth; amountUsdc: string; sharePct: number; leverage: number; riskAck: boolean; consent: Record<string, unknown> }) =>
    gql<{ startFollow: TxAnswer }>(`mutation(${AUTH}, $amountUsdc: String, $sharePct: Int, $leverage: Int, $riskAck: Boolean, $consent: JSON!) { startFollow(account: $account, auth: $auth, amountUsdc: $amountUsdc, sharePct: $sharePct, leverage: $leverage, riskAck: $riskAck, consent: $consent) }`, v).then((d) => d.startFollow),
  openAccount: (v: { account: string; auth: Auth; paid: string; amountUsdc: string }) =>
    gql<{ openAccount: TxAnswer }>(`mutation(${AUTH}, $paid: String!, $amountUsdc: String) { openAccount(account: $account, auth: $auth, paid: $paid, amountUsdc: $amountUsdc) }`, v).then((d) => d.openAccount),
  openSigned: (v: { account: string; auth: Auth; signed: string; amountUsdc: string }) =>
    gql<{ openSigned: TxAnswer }>(`mutation(${AUTH}, $signed: String!, $amountUsdc: String) { openSigned(account: $account, auth: $auth, signed: $signed, amountUsdc: $amountUsdc) }`, v).then((d) => d.openSigned),
  confirmFollow: (account: string, auth: Auth) => gql<{ confirmFollow: { ok: boolean } }>(`mutation(${AUTH}) { confirmFollow(account: $account, auth: $auth) }`, { account, auth }).then((d) => d.confirmFollow),
  pause: (account: string, auth: Auth) => gql<{ pause: unknown }>(`mutation(${AUTH}) { pause(account: $account, auth: $auth) }`, { account, auth }),
  resume: (account: string, auth: Auth) => gql<{ resume: unknown }>(`mutation(${AUTH}) { resume(account: $account, auth: $auth) }`, { account, auth }),
  updateSettings: (v: { account: string; auth: Auth; sharePct: number; maxDailyLossPct: number; leverage: number; riskAck: boolean }) =>
    gql<{ updateSettings: unknown }>(`mutation(${AUTH}, $sharePct: Int!, $maxDailyLossPct: Int!, $leverage: Int, $riskAck: Boolean) { updateSettings(account: $account, auth: $auth, sharePct: $sharePct, maxDailyLossPct: $maxDailyLossPct, leverage: $leverage, riskAck: $riskAck) }`, v),
  stopFollow: (account: string, auth: Auth) => gql<{ stopFollow: TxAnswer }>(`mutation(${AUTH}) { stopFollow(account: $account, auth: $auth) }`, { account, auth }).then((d) => d.stopFollow),
  withdraw: (account: string, auth: Auth, amountUsdc: string) => gql<{ withdraw: TxAnswer }>(`mutation(${AUTH}, $amt: String!) { withdraw(account: $account, auth: $auth, amountUsdc: $amt) }`, { account, auth, amt: amountUsdc }).then((d) => d.withdraw),
  deposit: (account: string, auth: Auth, amountUsdc: string) => gql<{ deposit: TxAnswer }>(`mutation(${AUTH}, $amt: String!) { deposit(account: $account, auth: $auth, amountUsdc: $amt) }`, { account, auth, amt: amountUsdc }).then((d) => d.deposit),
  buildSwap: (account: string, auth: Auth, inputMint: string, amount: string) =>
    gql<{ buildSwap: { id: number; tx: string; quote: SwapQuote } }>(`mutation(${AUTH}, $m: String!, $amt: String!) { buildSwap(account: $account, auth: $auth, inputMint: $m, amount: $amt) { id tx quote { inAmount outAmount outUsdc minOutUsdc feeUsdc feeBps priceImpactPct route } } }`, { account, auth, m: inputMint, amt: amount }).then((d) => d.buildSwap),
  swapSent: (account: string, auth: Auth, id: number, signature: string) => gql<{ swapSent: boolean }>(`mutation(${AUTH}, $id: Int!, $s: String!) { swapSent(id: $id, account: $account, auth: $auth, signature: $s) }`, { account, auth, id, s: signature }),
  buildPass: (account: string, auth: Auth) => gql<{ buildPass: { tx: string; amountUsdc: string } }>(`mutation(${AUTH}) { buildPass(account: $account, auth: $auth) }`, { account, auth }).then((d) => d.buildPass),
  confirmPass: (account: string, auth: Auth, signature: string) => gql<{ confirmPass: Feed }>(`mutation(${AUTH}, $s: String!) { confirmPass(account: $account, auth: $auth, signature: $s) { ${FEED} } }`, { account, auth, s: signature }).then((d) => d.confirmPass),
};
