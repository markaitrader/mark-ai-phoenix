import { useEffect, useRef, useState } from "react";
import { api, type Activity, type Config } from "../api";
import { Button, Icon, Switch, toast, usd, when } from "../ui";
import { session } from "../wallet";

export function SocialCard({ cfg }: { cfg: Config | null }) {
  const x = cfg?.social.x ?? "https://x.com/AskMarkAI";
  const handle = x.replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//, "@").replace(/\/$/, "");
  return (
    <section className="card">
      <h3>On Social</h3>
      <p className="fineprint big">Mark's calls, results and how he reasons about the market, posted as {handle}.</p>
      <div className="row-actions wrap">
        <a className="btn" data-tone="plain" href={x} target="_blank" rel="noreferrer"><span className="btn__label"><Icon.logoX /> See {handle}</span></a>
        {cfg?.social.telegram && <a className="btn" data-tone="plain" href={cfg.social.telegram} target="_blank" rel="noreferrer"><span className="btn__label"><Icon.telegram /> Telegram</span></a>}
        <a className="btn" data-tone="plain" href="https://app.phoenix.trade" target="_blank" rel="noreferrer"><span className="btn__label">Open Phoenix</span></a>
      </div>
    </section>
  );
}

/** Alerts on this device while the page is open (the browser's own notifications). */
export function AlertsCard({ items }: { items: Activity[] | null }) {
  const supported = typeof window !== "undefined" && "Notification" in window;
  const [on, setOn] = useState(() => supported && Notification.permission === "granted" && localStorage.getItem("alerts") === "on");
  const seen = useRef<Set<number> | null>(null);

  useEffect(() => {
    if (!items) return;
    if (seen.current === null) { seen.current = new Set(items.map((i) => i.id)); return; }
    for (const i of items) {
      if (seen.current.has(i.id)) continue;
      seen.current.add(i.id);
      if (on && (i.action === "opened" || i.action === "closed")) {
        new Notification(`Mark ${i.action} ${i.side} ${i.symbol}`, { body: i.pnlUsd != null ? `Result: ${usd(i.pnlUsd, { sign: true })}` : "On your Phoenix account", icon: "/favicon.ico" });
      }
    }
  }, [items, on]);

  const turnOn = async () => {
    if (!supported) return toast("This browser cannot show notifications.", "error");
    const p = await Notification.requestPermission();
    if (p !== "granted") return toast("Notifications are blocked for this site in your browser settings.", "error");
    localStorage.setItem("alerts", "on");
    setOn(true);
    toast("Alerts are on for this device.", "ok");
  };

  return (
    <section className="card alerts">
      <div className="alerts__row">
        <div>
          <h3>Alerts</h3>
          <p className="fineprint big">Get a notification on this device when Mark opens or closes a trade for you.</p>
        </div>
        {on ? <Switch label="Alerts" on={on} onChange={(v) => { setOn(v); localStorage.setItem("alerts", v ? "on" : "off"); }} /> : <Button tone="plain" onClick={turnOn}><Icon.bell /> Turn on alerts</Button>}
      </div>
    </section>
  );
}

export function ActivityCard({ items, signedIn, onSignIn }: { items: Activity[] | null; signedIn: boolean; onSignIn: () => void }) {
  const shown = (items ?? []).filter((i) => i.action !== "skipped" || items!.length < 20);
  return (
    <section className="card activity">
      <h3>What it did</h3>
      {!shown.length ? (
        <div className="empty">
          <span className="empty__icon"><Icon.clock /></span>
          <b>{signedIn ? "No trades yet" : "Your trades show up here"}</b>
          <p>When Mark opens or closes a position for you, it shows up here, with what it made or lost.</p>
          {!signedIn && <Button tone="plain" onClick={onSignIn}>Connect wallet</Button>}
        </div>
      ) : (
        <ul className="acts">
          {shown.map((a) => (
            <li key={a.id}>
              <span className="acts__badge" data-action={a.action}>{a.action === "opened" ? "↗" : a.action === "closed" ? "✓" : a.action === "skipped" ? "–" : "!"}</span>
              <span className="acts__main">
                <b>{a.action === "opened" ? "Opened" : a.action === "closed" ? "Closed" : a.action === "skipped" ? "Skipped" : "Failed"} {a.side} {a.symbol}</b>
                <small>{a.note ?? (a.size ? `${a.size} ${a.symbol}${a.price ? ` @ ${a.price.toLocaleString("en-US", { maximumFractionDigits: 4 })}` : ""}` : "")}</small>
              </span>
              <span className="acts__end">
                {a.pnlUsd != null && <b className={a.pnlUsd >= 0 ? "pos" : "neg"}>{usd(a.pnlUsd, { sign: true })}</b>}
                <small>{when(a.at)}</small>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Loads the customer's activity with the session signature (never asks the wallet by itself). */
export function useActivity(account: string | null, tick: number) {
  const [items, setItems] = useState<Activity[] | null>(null);
  useEffect(() => {
    if (!account) { setItems(null); return; }
    let live = true;
    const load = async () => {
      const s = await session(account, false).catch(() => null);
      if (!s) return;
      const a = await api.activity(account, s).catch(() => null);
      if (live && a) setItems(a);
    };
    void load();
    const id = setInterval(load, 30_000);
    return () => { live = false; clearInterval(id); };
  }, [account, tick]);
  return items;
}

const FAQ: [string, string][] = [
  ["Where does my money go?", "Into your own Phoenix account, a perps exchange on Solana. It never passes through Mark or this site. You see it in Phoenix with the same wallet."],
  ["Can the bot take my money?", "No. Phoenix separates the right to trade from the right to withdraw. Mark gets a fresh key that is the 'position authority' of your account: it can place and cancel orders, nothing else. Withdrawals need your wallet's signature."],
  ["How big is each trade?", "A fifth of the money you let Mark use, at your leverage (5× unless you chose 7× or 10×). With 100 USDC at 5×, one trade is about 100 USD in size. At most five trades are open at once."],
  ["How does a trade end?", "Every trade gets its stop and its last target on chain the moment it opens. When the first target is reached, the stop moves just behind the entry. When Mark posts a close, his part is closed at market."],
  ["What does it cost?", "Mark takes 0.05 % of every filled order he places for you, through Phoenix's builder program. Swaps into USDC carry our swap fee, shown in the quote. Seeing every trade in advance is optional, 5 USDC a month."],
  ["How do I get my money out?", "Withdraw any time from 'Your account' or directly in Phoenix. Money in an open trade is held as margin until the trade closes. Press Stop to close Mark's trades and take his permission back."],
  ["What if it goes badly?", "Leveraged trading can lose some or all of the money in the account. Your daily loss limit stops new trades for the day once it is reached, and every trade has its stop on chain. Past results do not predict future results."],
];

export function FaqCard() {
  const [open, setOpen] = useState<number | null>(null);
  return (
    <section className="card faq">
      {FAQ.map(([q, a], i) => (
        <div key={q} className="faq__item" data-open={open === i || undefined}>
          <button type="button" className="faq__q" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>
            {q}<Icon.chevron />
          </button>
          <div className="faq__a"><div><p>{a}</p></div></div>
        </div>
      ))}
    </section>
  );
}
