import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Performance as Perf, type Range } from "../api";
import { Roll } from "../kit/Roll";
import { Segmented, Sheet, compactUsd, day, pct, usd } from "../ui";

const RANGES: { value: Range; label: string }[] = [{ value: "D1", label: "1D" }, { value: "W1", label: "1W" }, { value: "M1", label: "1M" }, { value: "ALL", label: "All" }];
const W = 640, H = 200, PAD = 6;

/** Phone-sized screens get iOS sheets instead of hover bubbles. */
function usePhone() {
  const q = "(max-width: 560px), (hover: none)";
  const [m, setM] = useState(() => typeof window !== "undefined" && window.matchMedia(q).matches);
  useEffect(() => {
    const mq = window.matchMedia(q);
    const f = () => setM(mq.matches);
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, []);
  return m;
}

export function PerformanceCard() {
  const [range, setRange] = useState<Range>("ALL");
  const [data, setData] = useState<Perf | null>(null);
  const [failed, setFailed] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [why, setWhy] = useState(false);

  useEffect(() => {
    let live = true;
    const load = () => api.performance(range).then((p) => { if (live) { setData(p); setFailed(false); } }, () => live && setFailed(true));
    void load();
    const id = setInterval(load, 30_000);
    return () => { live = false; clearInterval(id); };
  }, [range]);

  const pts = data?.points ?? [];
  const geo = useMemo(() => {
    if (pts.length < 2) return null;
    const t0 = pts[0]!.t, t1 = pts[pts.length - 1]!.t;
    let lo = Infinity, hi = -Infinity;
    for (const p of pts) { lo = Math.min(lo, p.v); hi = Math.max(hi, p.v); }
    if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
    const x = (t: number) => PAD + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * PAD);
    const y = (v: number) => PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD);
    // steps: the value holds until the next event, as an account's equity does between trades
    let d = `M${x(pts[0]!.t).toFixed(1)} ${y(pts[0]!.v).toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) d += ` H${x(pts[i]!.t).toFixed(1)} V${y(pts[i]!.v).toFixed(1)}`;
    return { d, area: `${d} L${x(t1).toFixed(1)} ${H} L${x(t0).toFixed(1)} ${H} Z`, x, y };
  }, [pts]);

  const first = pts[0]?.v ?? 0;
  const at = hover !== null ? pts[hover] : undefined;
  const value = at ? at.v : data?.valueUsd ?? 1000;
  const pnl = at ? at.v - first : data?.pnlUsd ?? 0;
  const p = at ? (first > 0 ? (at.v / first - 1) * 100 : 0) : data?.pnlPct ?? 0;
  const start = data?.since ? day(data.since) : null;
  const phone = usePhone();
  const explain = (
    <>
      If you had put $1,000 in{start ? ` on ${start}` : " at the start of this window"} and Mark had traded it, this is its value now. Each time range starts again at $1,000.
      <br /><br />
      {data?.source === "account"
        ? "It follows the equity of Mark's own Phoenix account, fees included."
        : data?.source === "site"
        ? "It follows Mark's published account (markaitrader.com): every call of his, a fifth of the money at 5×, fees included, open trades at today's price."
        : "It follows every call of Mark's with his rules: a fifth of the money at 5×, fees on both sides, open trades at today's price."}
      {" "}Your own result depends on when you start, your share and your leverage. Past results do not predict future results.
    </>
  );
  const up = pnl >= 0;
  const svg = useRef<SVGSVGElement>(null);

  const scrub = (clientX: number) => {
    const el = svg.current;
    if (!el || !geo || pts.length < 2) return;
    const r = el.getBoundingClientRect();
    const t = pts[0]!.t + ((clientX - r.left) / r.width) * (pts[pts.length - 1]!.t - pts[0]!.t);
    let best = 0;
    for (let i = 0; i < pts.length; i++) if (pts[i]!.t <= t) best = i;
    setHover(best);
  };

  return (
    <section className="card perf">
      <div className="perf__top">
        <div className="perf__head">
          <span className="perf__label">$1,000 invested{start ? ` on ${start}` : ""}</span>
          <div className="perf__value">
            {data ? <Roll>{usd(value)}</Roll> : "—"}
          </div>
          <div className="perf__sub">
            <span className="perf__pct" data-up={up || undefined}>{data ? `${usd(pnl, { sign: true })} · ${pct(p)}` : ""}</span>
            <span>{at ? `on ${day(at.t)}` : failed ? "not available right now" : data ? (data.points.length ? "now" : "no calls yet") : "loading…"}</span>
            <span className="tip" data-open={(why && !phone) || undefined} onMouseEnter={() => !phone && setWhy(true)} onMouseLeave={() => !phone && setWhy(false)}>
              <button type="button" className="qmark" aria-expanded={why} aria-describedby={phone ? undefined : "perf-tip"} onClick={() => setWhy(!why)} onBlur={() => !phone && setWhy(false)} aria-label="What is this number?">?</button>
              {!phone && <span role="tooltip" id="perf-tip" className="tip__bubble"><b>What $1,000 would be worth</b>{explain}</span>}
            </span>
          </div>
        </div>
        <div className="perf__side">
          <div className="stats">
            <div className="stat"><span>Exposure</span><b>{data ? `${compactUsd(data.exposureUsd)} · ${data.exposureX.toFixed(1)}×` : "—"}</b></div>
            <div className="stat"><span>Open</span><b>{data?.openCount ?? "—"}</b></div>
            <div className="stat"><span>Since</span><b>{data?.since ? day(data.since) : "—"}</b></div>
          </div>
          <Segmented label="Time range" size="sm" options={RANGES} value={range} onChange={(r) => { setRange(r); setHover(null); }} />
        </div>
      </div>
      <Sheet open={phone && why} onClose={() => setWhy(false)} title="What $1,000 would be worth">
        <p className="sheet__lead small">{explain}</p>
      </Sheet>
      <div className="chart" data-up={up || undefined}>
        {geo ? (
          <svg
            ref={svg} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Performance ${data ? usd(data.pnlUsd, { sign: true }) : ""}`}
            onPointerMove={(e) => scrub(e.clientX)} onPointerDown={(e) => scrub(e.clientX)} onPointerLeave={() => setHover(null)}
          >
            <defs>
              <linearGradient id="fill" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="var(--chart)" stopOpacity="0.22" />
                <stop offset="1" stopColor="var(--chart)" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={geo.area} fill="url(#fill)" />
            <path d={geo.d} fill="none" stroke="var(--chart)" strokeWidth="2.25" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
            {at && <line x1={geo.x(at.t)} x2={geo.x(at.t)} y1={0} y2={H} className="chart__hair" vectorEffect="non-scaling-stroke" />}
          </svg>
        ) : (
          <div className="chart__empty">{failed ? "The chart is not available right now." : data ? "The chart starts with Mark's first call." : ""}</div>
        )}
        {at && geo && <span className="chart__dot" style={{ left: `${(geo.x(at.t) / W) * 100}%`, top: `${(geo.y(at.v) / H) * 100}%` }} />}
      </div>
    </section>
  );
}
