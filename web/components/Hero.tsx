import mark from "../../public/img/mark.jpg";
import phoenix from "../../public/img/phoenix.png";
import { Icon, short } from "../ui";
import { AccountMenu } from "./AccountMenu";

export function Hero({ account, onWallet, canSettings, onSettings, onLogout }: { account: string | null; onWallet: () => void; canSettings: boolean; onSettings: () => void; onLogout: () => void }) {
  return (
    <header className="hero">
      <div className="hero__glow" aria-hidden />
      <nav className="hero__nav">
        <span className="logo"><b>MARK</b><span>AI</span></span>
        <div className="hero__buttons">
          <button type="button" className="glass" data-on={account ? true : undefined} onClick={onWallet}>
            {account ? <span className="glass__dot" /> : <Icon.wallet />}
            {account ? short(account) : "Wallet"}
          </button>
          {account
            ? <AccountMenu account={account} canSettings={canSettings} onSettings={onSettings} onLogout={onLogout} />
            : <button type="button" className="glass" onClick={onWallet}><Icon.person /> Account</button>}
        </div>
      </nav>
      <div className="hero__copy">
        <h1>Mark AI Trader</h1>
        <p>
          Put in dollars and Mark copies his own calls onto your{" "}
          <a className="phx-pill" href="https://phoenix.trade" target="_blank" rel="noreferrer"><img src={phoenix} alt="" />Phoenix</a>{" "}
          account. Watch your money grow or shrink, and take it out any time.
        </p>
        <figure className="portrait">
          <img src={mark} alt="Mark, the AI trader" />
        </figure>
      </div>
    </header>
  );
}
