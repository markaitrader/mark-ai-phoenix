import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon, short } from "../ui";

type Props = {
  account: string;
  /** Settings can be changed (the customer follows Mark); otherwise the row is shown disabled with why */
  canSettings: boolean;
  onSettings: () => void;
  onLogout: () => void;
};

/**
 * The Account button of the hero and its menu (iOS context-menu look). The menu is rendered into <body> and pinned under the button: the hero
 * clips what overflows it. It follows the button when the page scrolls or resizes, and closes on a choice, a tap elsewhere, Escape, or once the
 * button is scrolled out of view.
 */
export function AccountMenu({ account, canSettings, onSettings, onLogout }: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  const place = () => {
    const r = btn.current?.getBoundingClientRect();
    if (!r || r.bottom < 0) { setOpen(false); return; }
    setPos({ top: r.bottom + 8, right: Math.max(8, innerWidth - r.right) });
  };
  useLayoutEffect(() => { if (open) place(); }, [open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const away = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { close(); btn.current?.focus(); } };
    document.addEventListener("pointerdown", away);
    window.addEventListener("keydown", key);
    window.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    return () => { document.removeEventListener("pointerdown", away); window.removeEventListener("keydown", key); window.removeEventListener("scroll", place); window.removeEventListener("resize", place); };
  }, [open]);
  // keyboard users land on the first choice
  useEffect(() => { if (open && pos) menu.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true }); }, [open, !!pos]);

  const pick = (fn: () => void) => () => { setOpen(false); fn(); };

  return (
    <>
      <button ref={btn} type="button" className="glass" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon.person /> Account <span className="glass__chev" data-open={open || undefined}><Icon.chevron /></span>
      </button>
      {open && pos && createPortal(
        <div ref={menu} className="menu" role="menu" aria-label="Account" style={{ top: pos.top, right: pos.right }}>
          <div className="menu__head">Signed in as <b>{short(account)}</b></div>
          <button type="button" role="menuitem" className="menu__item" disabled={!canSettings} onClick={pick(onSettings)}>
            <span><b>Settings</b>{!canSettings && <small>After you follow Mark</small>}</span><Icon.gear />
          </button>
          <button type="button" role="menuitem" className="menu__item" data-tone="danger" onClick={pick(onLogout)}>
            <span><b>Log out</b></span><Icon.logout />
          </button>
        </div>,
        document.body,
      )}
    </>
  );
}
