import { useEffect, useState } from "react";
import { api, type CallView, type Feed } from "../api";
import { Button, Icon, day, pct, price, toast, toastError, when } from "../ui";
import { session, signAndSend } from "../wallet";

const COIN_TINT: Record<string, string> = { BTC: "#f7931a", ETH: "#627eea", SOL: "#9945ff", BNB: "#f3ba2f", ZEC: "#ecb244", XRP: "#23292f", DOGE: "#c2a633" };
const tint = (s: string) => COIN_TINT[s] ?? `hsl(${[...s].reduce((a, c) => a + c.charCodeAt(0), 0) % 360} 55% 55%)`;

function CallRow({ c, open }: { c: CallView; open: boolean }) {
  const long = c.side === "LONG";
  const pnl = c.pnlPct;
  return (
    <li className="call">
      <span className="call__coin" style={{ background: tint(c.symbol) }}>{c.symbol.slice(0, 1)}</span>
      <span className="call__main">
        <b>{c.symbol} <em className={long ? "pos" : "neg"}>{long ? "Long" : "Short"}</em></b>
        <small>{open ? `entry ${price(c.entry)} · stop ${price(c.stop)}${c.tp3 ? ` · target ${price(c.tp3)}` : ""}` : c.status === "open" ? `opened ${when(c.openedAt)}` : `closed ${c.closedAt ? day(c.closedAt) : ""}`}</small>
      </span>
      <span className="call__end">
        <b className={pnl === null ? "" : pnl >= 0 ? "pos" : "neg"}>{pnl === null ? "—" : pct(pnl)}</b>
        <small>{open ? (c.markPx ? `now ${price(c.markPx)}` : "") : c.status === "open" ? "open" : "on margin"}</small>
      </span>
    </li>
  );
}

export function FeedCard({ account, onConnect }: { account: string | null; onConnect: () => void }) {
  const [feed, setFeed] = useState<Feed | null>(null);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const s = account ? await session(account, false).catch(() => null) : null;
      const f = await api.feed(account ?? undefined, s ?? undefined).catch(() => null);
      if (live && f) setFeed(f);
    };
    void load();
    const id = setInterval(load, 30_000);
    return () => { live = false; clearInterval(id); };
  }, [account]);

  const unlock = async () => {
    if (!account) return onConnect();
    try {
      const s = (await session(account))!;
      const { tx, amountUsdc } = await api.buildPass(account, s);
      const sig = await signAndSend(tx);
      toast(`Paid ${amountUsdc} USDC. Checking on chain…`);
      setFeed(await api.confirmPass(account, s!, sig));
      toast("Unlocked for 30 days. It does not renew by itself.", "ok");
    } catch (e) { toastError(e); }
  };

  const locked = feed?.locked ?? true;
  const openN = Math.max(2, Math.min(4, feed?.openCount ?? 2));
  const latestN = 3;
  return (
    <section className="card feed" data-locked={locked || undefined}>
      <div className="feed__body" aria-hidden={locked || undefined}>
        <h3>Open positions</h3>
        {locked ? <Placeholder n={openN} /> : feed!.open.length ? <ul className="calls">{feed!.open.map((c) => <CallRow key={c.id} c={c} open />)}</ul> : <p className="fineprint">No open position right now.</p>}
        <h3 className="feed__h2">Latest calls</h3>
        {locked ? <Placeholder n={latestN} /> : <ul className="calls">{feed!.latest.map((c) => <CallRow key={c.id} c={c} open={false} />)}</ul>}
      </div>
      {locked && (
        <div className="paywall">
          <span className="paywall__icon"><Icon.lock /></span>
          <h4>See every trade</h4>
          <p>The positions open now and every new call, for {feed?.priceUsdc ?? 5} USDC a month from your wallet. It does not renew by itself.</p>
          <Button wide onClick={unlock}>Unlock for ${feed?.priceUsdc ?? 5} a month</Button>
        </div>
      )}
      {!locked && feed?.until && <p className="fineprint feed__until">Unlocked until {day(feed.until)}.</p>}
    </section>
  );
}

/** Rows of bars behind the paywall: the shape of the list, never made-up trades. */
function Placeholder({ n }: { n: number }) {
  return (
    <ul className="calls calls--ph">
      {Array.from({ length: n }, (_, i) => (
        <li key={i} className="call">
          <span className="call__coin" style={{ background: ["#f7931a", "#627eea", "#9945ff", "#ecb244"][i % 4] }} />
          <span className="call__main"><i style={{ width: 70 + (i % 3) * 14 }} /><i className="thin" style={{ width: 150 + (i % 2) * 40 }} /></span>
          <span className="call__end"><i className={i % 3 === 1 ? "neg" : "pos"} style={{ width: 56 }} /><i className="thin" style={{ width: 70 }} /></span>
        </li>
      ))}
    </ul>
  );
}
