import { useState } from "react";
import { api, type Config, type FollowerStatus } from "../api";
import { Button, Icon, Segmented, Sheet, Switch, price, toast, toastError, usd } from "../ui";
import { actionAuth, signAndSendAll } from "../wallet";
import { FollowSheet } from "./Fund";
import { PhoenixLink } from "./PhoenixLink";

/** `settingsOpen` / `onSettings`: the settings sheet is opened from here or from the hero's Account menu. */
type Props = { cfg: Config | null; account: string; follower: FollowerStatus; onChanged: () => Promise<void>; settingsOpen: boolean; onSettings: (open: boolean) => void };

export function AccountCard({ cfg, account, follower, onChanged, settingsOpen: settings, onSettings: setSettings }: Props) {
  const [withdraw, setWithdraw] = useState(false);
  const [refollow, setRefollow] = useState(false);
  const paused = follower.status === "paused";

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    try { await fn(); if (ok) toast(ok, "ok"); await onChanged(); } catch (e) { toastError(e); }
  };
  const stop = async () => {
    try {
      const auth = await actionAuth("stop", account);
      const r = await api.stopFollow(account, auth);
      if (r.txs?.length) {
        await signAndSendAll(r.txs);
        // the revoke landed: a second stop deletes Mark's key once the chain shows the wallet as authority again
        await new Promise((res) => setTimeout(res, 2500));
        const again = await api.stopFollow(account, await actionAuth("stop", account));
        toast(again.text ?? "Stopped.", again.finished ? "ok" : "info", 8000);
      } else toast(r.text ?? "Stopped.", r.finished ? "ok" : "info", 8000);
      await onChanged();
    } catch (e) { toastError(e); }
  };

  if (!follower.following && !follower.stopping) {
    // after a stop (or before a start) the money stays on the customer's own Phoenix account: it is shown and can be withdrawn from here
    const value = follower.accountValueUsd ?? 0;
    if (!(value > 0) && !(follower.withdrawableUsd ?? 0)) return null;
    return (
      <section className="card account">
        <div className="card__title-row">
          <div className="card__title"><h3>Your account</h3><PhoenixLink /></div>
          <span className="pill">Not following</span>
        </div>
        <div className="kv">
          <div><span>Value on Phoenix</span><b>{usd(value)}</b></div>
          <div><span>Free to withdraw</span><b>{follower.withdrawableUsd != null ? usd(follower.withdrawableUsd) : "—"}</b></div>
        </div>
        <p className="fineprint">Mark no longer trades on this account. Your money stays on your own Phoenix account until you withdraw it, here or in Phoenix.</p>
        {value < (cfg?.minDepositUsdc ?? 20) && <p className="fineprint">To follow Mark again with {usd(value)}, add money above first: he needs at least {usd(cfg?.minDepositUsdc ?? 20)}.</p>}
        <div className="row-actions wrap">
          {value >= (cfg?.minDepositUsdc ?? 20) && <Button onClick={() => setRefollow(true)} disabled={cfg?.open === false}>Follow again</Button>}
          <Button tone="plain" onClick={() => setWithdraw(true)}>Withdraw</Button>
        </div>
        {cfg && <FollowSheet open={refollow} onClose={() => setRefollow(false)} cfg={cfg} account={account} amount="" onAccountUsd={value} onDone={async () => { setRefollow(false); await onChanged(); }} />}
        <WithdrawSheet open={withdraw} onClose={() => setWithdraw(false)} account={account} free={follower.withdrawableUsd ?? null} margin={follower.marginUsd ?? null} total={follower.accountValueUsd ?? null} onDone={async () => { setWithdraw(false); await onChanged(); }} />
      </section>
    );
  }
  if (!follower.following) {
    return (
      <section className="card account">
        <div className="card__title-row"><div className="card__title"><h3>Your account</h3><PhoenixLink /></div></div>
        <p className="fineprint">{follower.stoppingText}</p>
        <div className="row-actions"><Button tone="danger" onClick={stop}>Finish stop</Button></div>
      </section>
    );
  }

  return (
    <section className="card account">
      <div className="card__title-row">
        <div className="card__title"><h3>Your account</h3><PhoenixLink /></div>
        <span className="pill" data-tone={paused ? "warn" : "ok"}>{paused ? "Paused" : "Following"}</span>
      </div>
      <div className="kv">
        <div><span>Value on Phoenix</span><b>{follower.accountValueUsd != null ? usd(follower.accountValueUsd) : "—"}</b></div>
        <div><span>Mark's permission</span><b className={follower.permission === "mark" ? "pos" : "neg"}>{follower.permission === "mark" ? "Trade only" : follower.permission === null ? "—" : "Not on Phoenix"}</b></div>
        <div><span>Leverage · share</span><b>{follower.leverage}× · {follower.sharePct}%</b></div>
        <div><span>Daily loss limit</span><b>{follower.maxDailyLossPct}%</b></div>
      </div>
      <p className="safety"><Icon.shield /> Mark's key can place and cancel trades on your account. It cannot withdraw: only your wallet can.</p>
      {follower.warnings?.map((w) => <p key={w} className="warn">{w}</p>)}
      {follower.lastError && <p className="warn">Last run: {follower.lastError}</p>}
      {!!follower.trades?.length && (
        <ul className="mini">
          {follower.trades.map((t) => (
            <li key={t.callId}><b className={t.side === "long" ? "pos" : "neg"}>{t.side === "long" ? "Long" : "Short"}</b> {t.coin} <span>{t.size} @ {price(t.entry)}{t.stop ? ` · stop ${price(t.stop)}` : ""}{t.takeProfit ? ` · target ${price(t.takeProfit)}` : ""}</span></li>
          ))}
        </ul>
      )}
      <div className="row-actions wrap">
        {paused
          ? <Button tone="tinted" onClick={() => act(async () => api.resume(account, await actionAuth("resume", account)), "Mark trades for you again.")}>Resume</Button>
          : <Button tone="tinted" onClick={() => act(async () => api.pause(account, await actionAuth("pause", account)), "Paused: no new trades. Open ones are still managed.")}>Pause</Button>}
        <Button tone="plain" onClick={() => setSettings(true)}>Settings</Button>
        <Button tone="plain" onClick={() => setWithdraw(true)}>Withdraw</Button>
        <Button tone="danger" onClick={stop}>Stop</Button>
      </div>
      {cfg && <SettingsSheet open={settings} onClose={() => setSettings(false)} cfg={cfg} account={account} follower={follower} onDone={async () => { setSettings(false); await onChanged(); }} />}
      <WithdrawSheet open={withdraw} onClose={() => setWithdraw(false)} account={account} free={follower.withdrawableUsd ?? null} margin={follower.marginUsd ?? null} total={follower.accountValueUsd ?? null} onDone={async () => { setWithdraw(false); await onChanged(); }} />
    </section>
  );
}

function SettingsSheet({ open, onClose, cfg, account, follower, onDone }: { open: boolean; onClose: () => void; cfg: Config; account: string; follower: FollowerStatus; onDone: () => Promise<void> }) {
  const [lev, setLev] = useState(follower.leverage ?? 5);
  const [share, setShare] = useState(follower.sharePct ?? 100);
  const [loss, setLoss] = useState(follower.maxDailyLossPct ?? 20);
  const [risk, setRisk] = useState(false);
  const minLoss = cfg.minLossByLeverage?.[String(lev)] ?? 5;
  const save = async () => {
    try {
      const v = { sharePct: share, maxDailyLossPct: loss, leverage: lev, riskAck: risk };
      await api.updateSettings({ account, auth: await actionAuth("settings", account, v), ...v });
      toast("Saved. Mark's next trades use these settings.", "ok");
      await onDone();
    } catch (e) { toastError(e); }
  };
  return (
    <Sheet open={open} onClose={onClose} title="Settings" footer={<Button wide onClick={save} disabled={loss < minLoss || (lev > 5 && lev !== follower.leverage && !risk)}>Sign and save</Button>}>
      <div className="group">
        <div className="group__row"><span>Leverage</span><Segmented label="Leverage" size="sm" value={lev} onChange={setLev} options={(cfg.leverages?.length ? cfg.leverages : [5]).map((l) => ({ value: l, label: `${l}×` }))} /></div>
        <div className="group__row"><span>Mark may use</span><Segmented label="Share" size="sm" value={share} onChange={setShare} options={[25, 50, 100].map((s) => ({ value: s, label: `${s}%` }))} /></div>
        <div className="group__row"><span>Stop for the day after a loss of</span><Segmented label="Daily loss limit" size="sm" value={loss} onChange={setLoss} options={[10, 20, 30, 50].map((s) => ({ value: s, label: `${s}%` }))} /></div>
        {lev > 5 && lev !== follower.leverage && <div className="group__row"><span>I understand the risk of {lev}×.</span><Switch label="Risk" on={risk} onChange={setRisk} /></div>}
      </div>
      {loss < minLoss && <p className="warn">At {lev}× the daily limit must be at least {minLoss}%: a single stop would hit a lower one.</p>}
    </Sheet>
  );
}

function WithdrawSheet({ open, onClose, account, free, margin, total, onDone }: { open: boolean; onClose: () => void; account: string; free: number | null; margin: number | null; total: number | null; onDone: () => Promise<void> }) {
  const [amount, setAmount] = useState("");
  const want = Number(amount.replace(",", "."));
  const tooMuch = free !== null && want > free + 0.005;
  const go = async () => {
    try {
      const a = amount.trim().replace(",", ".");
      const r = await api.withdraw(account, await actionAuth("withdraw", account, { amountUsdc: a }), a);
      await signAndSendAll(r.txs ?? []);
      toast(`${r.amountUsdc} USDC are on their way to your wallet.`, "ok");
      setAmount("");
      await onDone();
    } catch (e) { toastError(e); }
  };
  return (
    <Sheet open={open} onClose={onClose} title="Withdraw" footer={<Button wide onClick={go} disabled={!(want > 0) || tooMuch}>Sign and withdraw</Button>}>
      <p className="sheet__lead">From your Phoenix account straight back to your wallet, at any time. Only your wallet can do this. Mark sizes his next trade from what is left.</p>
      <label className="amount">
        <span className="amount__cur">$</span>
        <input inputMode="decimal" value={amount} placeholder="0" onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ""))} aria-label="Amount to withdraw" />
        <span className="amount__unit">USDC</span>
      </label>
      {free !== null ? (
        <div className="group">
          <div className="group__row"><span className="list__main"><b>Free to withdraw</b></span><b>{usd(free)}</b><button type="button" className="link" onClick={() => setAmount(String(free))}>Max</button></div>
          {!!margin && <div className="group__row"><span className="list__main"><b>Held for open trades</b><small>Free again when they close</small></span><b>{usd(margin)}</b></div>}
        </div>
      ) : total !== null && <p className="fineprint">About {usd(total)} on the account. Money held as margin for open trades can only be withdrawn once they close.</p>}
      {tooMuch && <p className="warn">That is more than is free right now. The rest is margin for open trades.</p>}
      {free !== null && !tooMuch && !!margin && want > 0 && want > free * 0.8 && <p className="warn">Taking out almost all free money leaves the open trades with little room: a move against them brings liquidation closer. Their stops stay in place.</p>}
    </Sheet>
  );
}
