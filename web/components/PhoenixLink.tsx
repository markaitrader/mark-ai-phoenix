import { useEffect, useRef, useState } from "react";
import phoenix from "../../public/img/phoenix.png";

const PORTFOLIO = "https://www.phoenix.trade/portfolio";
const touch = () => typeof matchMedia !== "undefined" && matchMedia("(hover: none)").matches;

/**
 * A round Phoenix icon that opens the customer's portfolio on Phoenix. Its label rolls out on hover; on a touch screen the first tap rolls it
 * out (and it rolls back after a moment or a tap elsewhere), the second tap opens Phoenix.
 */
export function PhoenixLink() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => setOpen(false), 3000);
    const away = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    return () => { clearTimeout(t); document.removeEventListener("pointerdown", away); };
  }, [open]);
  return (
    <a ref={ref} className="phx-link" data-open={open || undefined} href={PORTFOLIO} target="_blank" rel="noreferrer" aria-label="Open Phoenix"
      onClick={(e) => { if (touch() && !open) { e.preventDefault(); setOpen(true); } }}>
      <img src={phoenix} alt="" />
      <span className="phx-link__text"><span>Open Phoenix <span aria-hidden>↗</span></span></span>
    </a>
  );
}
