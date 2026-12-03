import { useEffect, useMemo, useState } from "react";
import { ApiError, api, type Config, type FollowerStatus, type SwapQuote, type Token, type TxAnswer } from "../api";
import { Button, Icon, Segmented, Sheet, Switch, toast, toastError, usd } from "../ui";
import { actionAuth, session, signAndSend, signAndSendAll, signOnly } from "../wallet";

const SOL = "So11111111111111111111111111111111111111112";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Decimal text -> base units text, or null when it is not a positive amount with at most `decimals` places. */
export function toBase(text: string, decimals: number): string | null {
  const m = /^(\d+)(?:\.(\d*))?$/.exec(text.trim().replace(",", "."));
  if (!m || (m[2] && m[2].length > decimals)) return null;
  const v = BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? "").padEnd(decimals, "0") || "0");
  return v > 0n ? v.toString() : null;
}
const cleanUsdc = (s: string) => s.trim().replace(",", ".");

/** Retries a step the chain may not show yet (a payment or a permission that just landed). */
async function untilLanded<T>(fn: () => Promise<T>, tries = 8): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) {
      const st = e instanceof ApiError ? e.status : undefined;
      if (i >= tries - 1 || (st !== 409 && st !== 503)) throw e;
      await sleep(2500);
    }
  }
}

type Props = { cfg: Config | null; account: string | null; follower: FollowerStatus | null; tokens: Token[] | null; onConnect: () => void; onChanged: () => Promise<void> };

export function FundCard({ cfg, account, follower, tokens, onConnect, onChanged }: Props) {
  const [mode, setMode] = useState<"usdc" | "swap">("usdc");
  const [amount, setAmount] = useState("100");
  const [sheet, setSheet] = useState(false);
  const usdc = tokens?.find((t) => t.isUsdc)?.uiAmount ?? (follower?.walletUsdc ? Number(follower.walletUsdc) : 0);
  const following = !!follower?.following;
  const min = cfg?.minDepositUsdc ?? 20;
  const lev = follower?.leverage ?? cfg?.defaultLeverage ?? 5;

  const depositMore = async () => {
    if (!account) return onConnect();
    try {
      const s = await session(account);
      const r = await api.deposit(account, s!, cleanUsdc(amount));
      await signAndSendAll(r.txs ?? []);
      toast(`${r.amountUsdc} USDC are on their way to your Phoenix account.`, "ok");
      await onChanged();
    } catch (e) { toastError(e); }
  };

  return (
    <section className="card fund">
      <div className="card__title-row">
        <h3>{following ? "Add money" : "Deposit"}</h3>
        <Segmented label="Pay with" size="sm" value={mode} onChange={setMode} options={[{ value: "usdc", label: "USDC" }, { value: "swap", label: "Swap coins" }]} />
      </div>
      {mode === "usdc" ? (
        <>
          <label className="amount">
            <span className="amount__cur">$</span>
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ""))} aria-label="Amount in USDC" />
            <span className="amount__unit">USDC</span>
          </label>
          <p className="fineprint">
            {account ? <>Your wallet has <b>{usd(usdc)}</b> USDC. </> : null}
            Each call takes a fifth of your money at the call's leverage ({lev}× for you), with its stop and last target on chain.
            {!following && <> At least {min} USDC.</>}
          </p>
          <div className="row-actions">
            {!account ? <Button onClick={onConnect}>Connect wallet</Button>
              : following ? <Button onClick={depositMore} disabled={!(Number(cleanUsdc(amount)) > 0)}>Deposit</Button>
              : <Button onClick={() => setSheet(true)} disabled={!(Number(cleanUsdc(amount)) >= min) || cfg?.open === false}>Deposit</Button>}
            {account && usdc > 0 && <button type="button" className="link" onClick={() => setAmount(String(Math.floor(usdc * 100) / 100))}>Use all</button>}
          </div>
        </>
      ) : (
        <SwapPanel cfg={cfg} account={account} tokens={tokens} onConnect={onConnect} onSwapped={async (out) => { await onChanged(); setAmount(String(Math.floor(out * 100) / 100)); setMode("usdc"); }} />
      )}
      {cfg && account && <FollowSheet open={sheet} onClose={() => setSheet(false)} cfg={cfg} account={account} amount={cleanUsdc(amount)} onDone={async () => { setSheet(false); await onChanged(); }} />}
    </section>
  );
}

// ---------- swap any coin into USDC ----------

function SwapPanel({ cfg, account, tokens, onConnect, onSwapped }: { cfg: Config | null; account: string | null; tokens: Token[] | null; onConnect: () => void; onSwapped: (outUsdc: number) => Promise<void> }) {
  const coins = useMemo(() => (tokens ?? []).filter((t) => !t.isUsdc), [tokens]);
  const [mint, setMint] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [q, setQ] = useState<SwapQuote | null>(null);
  const [qErr, setQErr] = useState<string | null>(null);
  const [pick, setPick] = useState(false);
  const token = coins.find((t) => t.mint === mint) ?? coins[0] ?? null;
  const base = token ? toBase(text, token.decimals) : null;
  const tooMuch = !!(token && base && BigInt(base) > BigInt(token.amount));

  useEffect(() => {
    setQ(null); setQErr(null);
    if (!token || !base || tooMuch) return;
    const id = setTimeout(() => { api.swapQuote(token.mint, base).then(setQ, (e) => setQErr(String(e?.message ?? e))); }, 400);
    return () => clearTimeout(id);
  }, [token?.mint, base, tooMuch]);

  const max = () => {
    if (!token) return;
    let a = BigInt(token.amount);
    if (token.mint === SOL) a = a > 20_000_000n ? a - 20_000_000n : 0n;          // keep a little SOL for network fees
    const s = (Number(a) / 10 ** token.decimals).toFixed(Math.min(token.decimals, 6));
    setText(s.replace(/\.?0+$/, ""));
  };

  const swap = async () => {
    if (!account || !token || !base) return;
    try {
      const s = (await session(account))!;
      const r = await api.buildSwap(account, s, token.mint, base);
      const sig = await signAndSend(r.tx);
      void api.swapSent(account, s, r.id, sig).catch(() => undefined);
      toast(`Swapped to about ${r.quote.outUsdc.toFixed(2)} USDC.`, "ok");
      await sleep(1500);
      await onSwapped(r.quote.outUsdc);
    } catch (e) { toastError(e); }
  };

  if (!account) return (
    <>
      <p className="fineprint">Swap SOL or any coin in your wallet into USDC with Jupiter, then deposit it. {cfg?.swapFeeBps ? `Our fee is ${(cfg.swapFeeBps / 100).toFixed(2)} %, included in the quote.` : ""}</p>
      <div className="row-actions"><Button onClick={onConnect}>Connect wallet</Button></div>
    </>
  );
  if (tokens && !coins.length) return <p className="fineprint">There is nothing to swap in this wallet: only USDC. Deposit it directly.</p>;

  return (
    <>
      <div className="swap">
        <button type="button" className="swap__token" onClick={() => setPick(true)} disabled={!coins.length}>
          {token?.icon ? <img src={token.icon} alt="" /> : <span className="swap__ph" />}
          <b>{token?.symbol ?? "…"}</b>
          <Icon.chevron />
        </button>
        <input className="swap__input" inputMode="decimal" placeholder="0" value={text} onChange={(e) => setText(e.target.value.replace(/[^\d.,]/g, ""))} aria-label="Amount to swap" />
        <button type="button" className="link" onClick={max}>Max</button>
      </div>
      <p className="fineprint">
        {token ? <>Balance {token.uiAmount.toLocaleString("en-US", { maximumFractionDigits: 6 })} {token.symbol}{token.usdValue !== null ? ` · ${usd(token.usdValue)}` : ""}. </> : null}
        {tooMuch ? <span className="neg">More than you hold.</span>
          : q ? <>You get about <b>{q.outUsdc.toFixed(2)} USDC</b> (at least {q.minOutUsdc.toFixed(2)}){q.feeBps ? `, our fee ${(q.feeBps / 100).toFixed(2)} % (${q.feeUsdc.toFixed(2)} USDC)` : ""}, via {q.route}.</>
          : qErr ? <span className="neg">{qErr}</span>
          : cfg?.swapFeeBps ? <>Our fee is {(cfg.swapFeeBps / 100).toFixed(2)} %, taken in USDC.</> : null}
      </p>
      <div className="row-actions"><Button onClick={swap} disabled={!q || tooMuch}><Icon.swap /> Swap to USDC</Button></div>
      <Sheet open={pick} onClose={() => setPick(false)} title="Pay with">
        <ul className="list">
          {coins.map((t) => (
            <li key={t.mint}>
              <button type="button" className="list__row" onClick={() => { setMint(t.mint); setText(""); setPick(false); }}>
                {t.icon ? <img className="list__icon" src={t.icon} alt="" /> : <span className="list__icon swap__ph" />}
                <span className="list__main"><b>{t.symbol}</b><small>{t.name}</small></span>
                <span className="list__end"><b>{t.uiAmount.toLocaleString("en-US", { maximumFractionDigits: 4 })}</b><small>{t.usdValue !== null ? usd(t.usdValue) : ""}</small></span>
                {t.mint === token?.mint && <span className="list__check"><Icon.check /></span>}
              </button>
            </li>
          ))}
        </ul>
      </Sheet>
    </>
  );
}

// ---------- first deposit: terms, leverage, the wallet's signatures ----------

const STEPS = ["Sign in", "Open your Phoenix account", "Deposit and give Mark permission", "Check on chain"];

/** Signs up for Mark. `amount` "" = no new deposit: Mark trades the money already on the Phoenix account (`onAccountUsd`), e.g. after a stop. */
export function FollowSheet({ open, onClose, cfg, account, amount, onAccountUsd, onDone }: { open: boolean; onClose: () => void; cfg: Config; account: string; amount: string; onAccountUsd?: number; onDone: () => Promise<void> }) {
  const again = amount === "";
  const leverages = cfg.leverages?.length ? cfg.leverages : [5];
  const [lev, setLev] = useState(cfg.defaultLeverage ?? 5);
  const [share, setShare] = useState(100);
  const [risk, setRisk] = useState(false);
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState<number | null>(null);
  const [needsOpening, setNeedsOpening] = useState(false);
  const points = cfg.consentPoints ?? [];
  const all = points.every((p) => ticks[p.key]) && (lev <= 5 || risk);

  const run = async () => {
    try {
      setStep(0);
      await session(account);
      const auth = await actionAuth("start", account, { amountUsdc: amount, sharePct: share, leverage: lev, riskAck: risk });
      const consent = { version: cfg.consentVersion, ...Object.fromEntries(points.map((p) => [p.key, true])) };
      let r = await api.startFollow({ account, auth, amountUsdc: amount, sharePct: share, leverage: lev, riskAck: risk, consent });
      if (r.opening || r.pay) {
        setNeedsOpening(true); setStep(1);
        const s = await session(account);
        // first choice: the wallet signs the opening itself (it pays the account rent); a wallet that changes what it signs uses the payment
        let opened: TxAnswer | null = null;
        let why = "";
        const res = r.opening ? await signOnly(r.opening.tx) : null;
        if (res && "signed" in res) {
          try { opened = await api.openSigned({ account, auth: s!, signed: res.signed, amountUsdc: amount }); }
          catch (e) { if (!(e instanceof ApiError && e.status === 422 && r.pay)) throw e; why = "changed"; }
        } else if (res) why = res.why === "changed" ? `${res.wallet} changed the opening transaction while signing (it adds its own instructions), and Phoenix only accepts its own` : `${res.wallet} can only sign and send at once, but Phoenix has to co-sign the opening before it is sent`;
        else why = "the server could not prepare an opening paid by your wallet";
        if (!opened) {
          if (!r.pay) throw new Error(`Your Phoenix account could not be opened: ${why}. The other way (you send 0.03 SOL and Mark opens it) is not available right now. Nothing was paid.`);
          const paid = await signAndSend(r.pay.tx);
          opened = await untilLanded(() => api.openAccount({ account, auth: s!, paid, amountUsdc: amount }));
        }
        r = opened;
      }
      setStep(2);
      if (r.txs?.length) await signAndSendAll(r.txs);
      setStep(3);
      const s = await session(account);
      await untilLanded(() => api.confirmFollow(account, s!));
      toast("You follow Mark now. He trades the next call for you.", "ok", 6000);
      setStep(null);
      await onDone();
    } catch (e) { setStep(null); toastError(e); }
  };

  return (
    <Sheet open={open} onClose={onClose} title="Follow Mark" footer={
      <Button wide onClick={run} disabled={!all} busy={step !== null}>{step === null ? (again ? "Sign and let Mark trade" : `Sign and deposit ${amount} USDC`) : STEPS[step]}</Button>
    }>
      <p className="sheet__lead">
        {again ? <>Mark trades the {onAccountUsd != null ? usd(onAccountUsd) : "money"} already on <b>your own</b> Phoenix account, nothing new is deposited.</> : <>Your {amount} USDC go into <b>your own</b> Phoenix account.</>} Mark gets a key that can place and cancel trades on it, and nothing else: he can never withdraw. You can take the permission back any time.
      </p>
      {step !== null && (
        <ol className="steps">
          {STEPS.map((t, i) => (i === 1 && !needsOpening ? null : (
            <li key={t} data-state={i < step ? "done" : i === step ? "now" : "next"}>{i < step ? <Icon.check /> : <span className="steps__dot" />}{t}</li>
          )))}
        </ol>
      )}
      <div className="group">
        <div className="group__row">
          <span>Leverage</span>
          <Segmented label="Leverage" size="sm" value={lev} onChange={(v) => { setLev(v); if (v <= 5) setRisk(false); }} options={leverages.map((l) => ({ value: l, label: `${l}×` }))} />
        </div>
        <div className="group__row">
          <span>Mark may use</span>
          <Segmented label="Share" size="sm" value={share} onChange={setShare} options={[25, 50, 100].map((s) => ({ value: s, label: `${s}%` }))} />
        </div>
        {lev > 5 && (
          <div className="group__row">
            <span>I understand that {lev}× can lose money {lev >= 10 ? "twice as fast as" : "faster than"} 5×.</span>
            <Switch label="Higher leverage risk" on={risk} onChange={setRisk} />
          </div>
        )}
      </div>
      <h4 className="group__title">Terms</h4>
      <div className="group">
        {points.map((p) => (
          <div key={p.key} className="group__row">
            <span>{p.text}</span>
            <Switch label={p.text} on={!!ticks[p.key]} onChange={(v) => setTicks({ ...ticks, [p.key]: v })} />
          </div>
        ))}
      </div>
      <p className="fineprint">A new Phoenix account costs a one-time 0.03 SOL, paid from your wallet. Leveraged trading can lose some or all of the money in the account.</p>
    </Sheet>
  );
}
