import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Config, type FollowerStatus, type Token } from "./api";
import { AccountCard } from "./components/Account";
import { ActivityCard, AlertsCard, FaqCard, SocialCard, useActivity } from "./components/Cards";
import { FeedCard } from "./components/Feed";
import { FundCard } from "./components/Fund";
import { Hero } from "./components/Hero";
import { PerformanceCard } from "./components/Performance";
import { PhoenixLink } from "./components/PhoenixLink";
import { Button, Icon, Sheet, Toasts, short, toast, toastError } from "./ui";
import { connect, disconnect, session, useWallet } from "./wallet";

export function App() {
  const w = useWallet();
  const account = w.account?.address ?? null;
  const [cfg, setCfg] = useState<Config | null>(null);
  const [walletSheet, setWalletSheet] = useState(false);
  const [follower, setFollower] = useState<FollowerStatus | null>(null);
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [tick, setTick] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);
  const activity = useActivity(account, tick);

  useEffect(() => { api.config().then(setCfg, () => undefined); }, []);

  /** Re-reads what depends on the wallet. `ask`: may ask the wallet for the session signature. */
  const refresh = useCallback(async (ask = false) => {
    if (!account) { setFollower(null); setTokens(null); setSignedIn(false); return; }
    api.walletTokens(account).then(setTokens, () => setTokens(null));
    const s = await session(account, ask).catch((e) => { if (ask) toastError(e); return null; });
    setSignedIn(!!s);
    if (!s) return;
    try { setFollower(await api.follower(account, s)); } catch (e) { toastError(e); }
    setTick((t) => t + 1);
  }, [account]);

  useEffect(() => { void refresh(false); }, [refresh]);

  /** Log out: the wallet is disconnected and the saved sign-in of this wallet is forgotten (the next sign-in asks the wallet again). */
  const logout = async () => {
    if (account) localStorage.removeItem(`session:${account}`);
    setSettingsOpen(false);
    await disconnect();
    toast("Logged out.");
  };

  return (
    <>
      <Hero account={account} onWallet={() => setWalletSheet(true)} canSettings={!!follower?.following} onSettings={() => { setSettingsOpen(true); accountRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }); }} onLogout={() => void logout()} />
      <main className="page">
        <div className="page__inner">
          <PerformanceCard />
          <div className="grid">
            <div className="col">
              <FundCard cfg={cfg} account={account} follower={follower} tokens={tokens} onConnect={() => setWalletSheet(true)} onChanged={() => refresh(true)} />
              <div ref={accountRef}>
                {account && signedIn && follower && <AccountCard cfg={cfg} account={account} follower={follower} onChanged={() => refresh(true)} settingsOpen={settingsOpen} onSettings={setSettingsOpen} />}
                {account && !signedIn && (
                  <section className="card signin">
                    <div className="card__title-row"><div className="card__title"><h3>Your account</h3><PhoenixLink /></div></div>
                    <p className="fineprint big">Sign in with your wallet to see your Phoenix account. It is a free signature: nothing is sent.</p>
                    <div className="row-actions"><Button onClick={() => refresh(true)}>Sign in</Button></div>
                  </section>
                )}
              </div>
              <FeedCard account={signedIn ? account : null} onConnect={() => (account ? refresh(true) : setWalletSheet(true))} />
            </div>
            <div className="col">
              <AlertsCard items={activity} />
              <ActivityCard items={activity} signedIn={signedIn} onSignIn={() => (account ? refresh(true) : setWalletSheet(true))} />
              <SocialCard cfg={cfg} />
              <FaqCard />
            </div>
          </div>
          <footer className="foot">
            <p>Non-custodial: your money stays in your own Phoenix account, and Mark's key can trade but never withdraw. Leveraged trading can lose some or all of the money in an account. Past results do not predict future results. Not available to US persons or in sanctioned countries.</p>
          </footer>
        </div>
      </main>
      <WalletSheet open={walletSheet} onClose={() => setWalletSheet(false)} onSignedIn={() => refresh(true)} />
      <Toasts />
    </>
  );
}

function WalletSheet({ open, onClose, onSignedIn }: { open: boolean; onClose: () => void; onSignedIn: () => Promise<void> }) {
  const w = useWallet();
  const account = w.account?.address ?? null;
  return (
    <Sheet open={open} onClose={onClose} title={account ? "Wallet" : "Connect a wallet"}>
      {account ? (
        <>
          <div className="group">
            <div className="group__row">
              {w.wallet?.icon && <img className="list__icon" src={w.wallet.icon} alt="" />}
              <span className="list__main"><b>{w.wallet?.name}</b><small>{short(account)}</small></span>
              <button type="button" className="link" onClick={() => { void navigator.clipboard?.writeText(account); toast("Address copied."); }}>Copy</button>
            </div>
          </div>
          <div className="row-actions"><Button tone="danger" wide onClick={async () => { await disconnect(); onClose(); }}>Disconnect</Button></div>
        </>
      ) : w.wallets.length ? (
        <ul className="list">
          {w.wallets.map((x) => (
            <li key={x.name}>
              <button type="button" className="list__row" disabled={w.connecting} onClick={async () => {
                try { await connect(x); onClose(); await onSignedIn(); } catch (e) { toastError(e); }
              }}>
                <img className="list__icon" src={x.icon} alt="" />
                <span className="list__main"><b>{x.name}</b><small>Solana</small></span>
                <span className="list__chev"><Icon.right /></span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="sheet__lead">No Solana wallet found in this browser. Install <a href="https://phantom.com/download" target="_blank" rel="noreferrer">Phantom</a>, <a href="https://www.solflare.com/download/" target="_blank" rel="noreferrer">Solflare</a> or <a href="https://backpack.app/download" target="_blank" rel="noreferrer">Backpack</a>, then reload this page. On a phone, open this page in your wallet app's browser.</p>
      )}
      <p className="fineprint">Your wallet stays yours: this site never sees your keys. You sign every step yourself.</p>
    </Sheet>
  );
}
