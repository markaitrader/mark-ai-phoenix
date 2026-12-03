/** Small iOS-style parts: segmented control, switch, sheet, banner toasts, SF-like icons, number formats. */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

// ---------- formats ----------

export const usd = (n: number, o: { sign?: boolean; cents?: boolean } = {}) => {
  const abs = Math.abs(n);
  const s = abs.toLocaleString("en-US", { minimumFractionDigits: o.cents === false ? 0 : 2, maximumFractionDigits: o.cents === false ? 0 : 2 });
  return `${n < 0 ? "−" : o.sign ? "+" : ""}$${s}`;
};
export const compactUsd = (n: number) => {
  const a = Math.abs(n);
  if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
};
export const pct = (n: number, sign = true) => `${n < 0 ? "−" : sign ? "+" : ""}${Math.abs(n).toFixed(2)}%`;
export const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric" });
export const when = (ms: number) => {
  const d = Date.now() - ms;
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
  return day(ms);
};
export const price = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 1 : n >= 10 ? 3 : n >= 1 ? 4 : 6 });
export const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

// ---------- icons (drawn to match SF Symbols' weight) ----------

const S = { fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
export const Icon = {
  wallet: () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><rect x="3" y="6" width="18" height="13" rx="3.2" {...S} /><path d="M3 9.5h18M16.5 14h1.2" {...S} /><path d="M6 6l9.2-2.6a1.6 1.6 0 0 1 2 1.2L17.6 6" {...S} /></svg>,
  person: () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="12" cy="8.2" r="3.7" {...S} /><path d="M4.8 20c.9-3.6 3.7-5.6 7.2-5.6s6.3 2 7.2 5.6" {...S} /></svg>,
  chevron: () => <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path d="m6.5 9.5 5.5 5.5 5.5-5.5" {...S} strokeWidth={2.2} /></svg>,
  right: () => <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden><path d="m9.5 6 6 6-6 6" {...S} strokeWidth={2.4} /></svg>,
  check: () => <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path d="m5.5 12.5 4.2 4.2 8.8-9.4" {...S} strokeWidth={2.6} /></svg>,
  clock: () => <svg viewBox="0 0 48 48" width="44" height="44" aria-hidden><circle cx="24" cy="24" r="19" fill="#fff" stroke="currentColor" strokeWidth="2.6" /><path d="M24 12.5V24l7.5 4.5" {...S} strokeWidth={3} /></svg>,
  bell: () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6.2 16.5V11a5.8 5.8 0 0 1 11.6 0v5.5l1.7 1.8H4.5Z" {...S} /><path d="M10 20.5a2.2 2.2 0 0 0 4 0" {...S} /></svg>,
  lock: () => <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden><rect x="5" y="10.5" width="14" height="10" rx="2.6" fill="currentColor" /><path d="M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5" {...S} strokeWidth={2.2} /></svg>,
  gear: () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="12" cy="12" r="3" {...S} /><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.5-2-3.4-2.3.9a7.5 7.5 0 0 0-2.6-1.5L14.2 2.5h-4l-.4 2.5a7.5 7.5 0 0 0-2.6 1.5l-2.3-.9-2 3.4 2 1.5a7.6 7.6 0 0 0 0 3l-2 1.5 2 3.4 2.3-.9a7.5 7.5 0 0 0 2.6 1.5l.4 2.5h4l.3-2.5a7.5 7.5 0 0 0 2.6-1.5l2.3.9 2-3.4Z" {...S} /></svg>,
  logout: () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M14 4.5H7.5a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2H14" {...S} /><path d="M10.5 12h9m-3.2-3.3L19.5 12l-3.2 3.3" {...S} /></svg>,
  shield: () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M12 3.2 5 6v5.6c0 4.4 3 7.9 7 9.2 4-1.3 7-4.8 7-9.2V6Z" {...S} /><path d="m8.8 12.2 2.3 2.3 4.2-4.5" {...S} /></svg>,
  swap: () => <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M7 5v13m0 0-3-3m3 3 3-3M17 19V6m0 0-3 3m3-3 3 3" {...S} /></svg>,
  x: () => <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden><path d="M4 4l16 16M20 4 4 20" {...S} strokeWidth={2.2} /></svg>,
  logoX: () => <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path fill="currentColor" d="M17.8 3h3.1l-6.8 7.7L22 21h-6.2l-4.9-6.3L5.3 21H2.2l7.3-8.3L2 3h6.4l4.4 5.8Zm-1.1 16.2h1.7L7.4 4.7H5.6Z" /></svg>,
  telegram: () => <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path fill="currentColor" d="M21.4 4.3 18.3 19c-.2 1-.8 1.3-1.7.8l-4.6-3.4-2.2 2.1c-.3.3-.5.5-1 .5l.3-4.7 8.6-7.8c.4-.3-.1-.5-.6-.2L6.5 13 2 11.6c-1-.3-1-1 .2-1.5L20 3.2c.8-.3 1.6.2 1.4 1.1Z" /></svg>,
};

// ---------- segmented control ----------

export function Segmented<T extends string | number>({ options, value, onChange, label, size = "md" }: { options: { value: T; label: ReactNode }[]; value: T; onChange: (v: T) => void; label: string; size?: "sm" | "md" }) {
  const i = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <div className="seg" data-size={size} role="radiogroup" aria-label={label} style={{ ["--n" as string]: options.length }}>
      <span className="seg__thumb" style={{ transform: `translateX(${i * 100}%)` }} />
      {options.map((o) => (
        <button key={String(o.value)} type="button" role="radio" aria-checked={o.value === value} data-on={o.value === value || undefined} className="seg__opt" onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------- switch ----------

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className="switch" data-on={on || undefined} onClick={() => onChange(!on)}><span className="switch__knob" /></button>;
}

// ---------- sheet ----------

export function Sheet({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => {
    if (open) { setMounted(true); const id = requestAnimationFrame(() => requestAnimationFrame(() => setShown(true))); return () => cancelAnimationFrame(id); }
    setShown(false);
    const t = setTimeout(() => setMounted(false), 420);
    return () => clearTimeout(t);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", k); document.body.style.overflow = ""; };
  }, [open, onClose]);
  if (!mounted) return null;
  return createPortal(
    <div className="sheet" data-shown={shown || undefined}>
      <div className="sheet__scrim" onClick={onClose} />
      <section className="sheet__panel" role="dialog" aria-modal aria-label={title}>
        <span className="sheet__grabber" aria-hidden />
        <header className="sheet__head">
          <h2>{title}</h2>
          <button type="button" className="sheet__close" onClick={onClose} aria-label="Close"><Icon.x /></button>
        </header>
        <div className="sheet__body">{children}</div>
        {footer && <footer className="sheet__foot">{footer}</footer>}
      </section>
    </div>,
    document.body,
  );
}

// ---------- banners ----------

type Toast = { id: number; text: string; tone: "info" | "ok" | "error" };
let toasts: Toast[] = [];
const tsubs = new Set<() => void>();
let nextId = 1;
export function toast(text: string, tone: Toast["tone"] = "info", ms = 4200) {
  const id = nextId++;
  toasts = [...toasts, { id, text, tone }].slice(-3);
  tsubs.forEach((f) => f());
  setTimeout(() => { toasts = toasts.filter((t) => t.id !== id); tsubs.forEach((f) => f()); }, ms);
}
export const toastError = (e: unknown) => toast(String((e as Error)?.message ?? e).replace(/^User rejected.*/i, "You cancelled in your wallet. Nothing was sent."), "error", 6500);

export function Toasts() {
  const list = useSyncExternalStore((f) => { tsubs.add(f); return () => tsubs.delete(f); }, () => toasts);
  return (
    <div className="toasts" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className="toast" data-tone={t.tone}>
          <span className="toast__dot" />
          {t.text}
        </div>
      ))}
    </div>
  );
}

// ---------- busy button ----------

export function Button({ children, onClick, tone = "primary", busy, disabled, wide, type = "button" }: { children: ReactNode; onClick?: () => void | Promise<void>; tone?: "primary" | "plain" | "tinted" | "danger"; busy?: boolean; disabled?: boolean; wide?: boolean; type?: "button" | "submit" }) {
  const [running, setRunning] = useState(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);
  const b = busy || running;
  return (
    <button type={type} className="btn" data-tone={tone} data-wide={wide || undefined} data-busy={b || undefined} disabled={disabled || b} onClick={async () => {
      if (!onClick) return;
      setRunning(true);
      try { await onClick(); } finally { if (live.current) setRunning(false); }
    }}>
      <span className="btn__label">{children}</span>
      {b && <span className="btn__spin" aria-hidden />}
    </button>
  );
}
