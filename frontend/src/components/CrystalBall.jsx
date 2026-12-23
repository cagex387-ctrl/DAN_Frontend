// A gold mirror ball, hanging still from a short chain and turning slowly on its own axis. Pure SVG:
// the tiles follow real latitude and longitude lines on a sphere, so they foreshorten toward the rim
// and slide across the face as it turns, the way a real ball's do. The light stays where the
// spotlight is, so each tile brightens as it turns into it. About 24 frames a second, and still for
// anyone who has asked their system for reduced motion.
import { useEffect, useState } from 'react';

const R = 50;
const LAT = 12;
const LON = 36;            // around the whole ball, 10 degrees each; about half face the room
const TURN_SECONDS = 24;   // one full turn
const rad = Math.PI / 180;
// Light from the upper left and slightly in front, toward the viewer.
const L = (() => { const v = [-0.45, 0.6, 0.66]; const n = Math.hypot(...v); return v.map((x) => x / n); })();

const mix = (a, b, t) => Math.round(a + (b - a) * t);
const gold = (t) => {
  // dark bronze -> gold -> pale champagne
  const k = Math.max(0, Math.min(1, t));
  const [lo, mid, hi] = [[70, 46, 10], [214, 172, 72], [255, 244, 205]];
  const [a, b, u] = k < 0.6 ? [lo, mid, k / 0.6] : [mid, hi, (k - 0.6) / 0.4];
  return `rgb(${mix(a[0], b[0], u)},${mix(a[1], b[1], u)},${mix(a[2], b[2], u)})`;
};

const project = (latDeg, lonDeg) => [
  R + R * Math.cos(latDeg * rad) * Math.sin(lonDeg * rad),
  R - R * Math.sin(latDeg * rad),
];

/** The tiles that face the room when the ball has turned by `turn` degrees. */
function tilesAt(turn) {
  const out = [];
  for (let i = 0; i < LAT; i += 1) {
    const a0 = -90 + (180 * i) / LAT;
    const a1 = -90 + (180 * (i + 1)) / LAT;
    for (let j = 0; j < LON; j += 1) {
      // Where this tile's band sits now, in -180..180, then cut to the visible half.
      let s0 = ((-180 + (360 * j) / LON + turn) % 360 + 540) % 360 - 180;
      let s1 = s0 + 360 / LON;
      if (s1 <= -90 || s0 >= 90) continue;
      s0 = Math.max(s0, -90);
      s1 = Math.min(s1, 90);
      const am = ((a0 + a1) / 2) * rad;
      const bm = ((s0 + s1) / 2) * rad;
      const n = [Math.cos(am) * Math.sin(bm), Math.sin(am), Math.cos(am) * Math.cos(bm)];
      const lit = Math.max(0, n[0] * L[0] + n[1] * L[1] + n[2] * L[2]);
      const jitter = (((i * 7 + j * 13) % 10) / 10) - 0.5;       // mirror tiles never sit quite flat
      const pts = [project(a0, s0), project(a0, s1), project(a1, s1), project(a1, s0)];
      if (Math.abs(pts[0][0] - pts[1][0]) < 0.25 && Math.abs(pts[2][0] - pts[3][0]) < 0.25) continue;
      // A tile that faces the spotlight squarely flashes - and since the ball turns, that moment
      // travels across it, which is what makes it read as a mirror ball and not a gold bauble.
      const glare = lit > 0.93 && (i + j) % 3 === 0;
      out.push({
        key: `${i}-${j}`,
        points: pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' '),
        fill: glare ? '#fffbe8' : gold(0.18 + lit * 0.72 + jitter * 0.22),
      });
    }
  }
  return out;
}

const still = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

function useTurn() {
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    if (still) return undefined;
    let raf = 0;
    let last = 0;
    const t0 = performance.now();
    const step = (now) => {
      raf = requestAnimationFrame(step);
      if (now - last < 1000 / 24) return;
      last = now;
      setTurn((((now - t0) / 1000) * 360) / TURN_SECONDS);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, []);
  return turn;
}

// Four-point glints that wink on the bright side.
const GLINTS = [
  { x: 33, y: 30, s: 13, d: '0s' },
  { x: 62, y: 46, s: 9, d: '1.3s' },
  { x: 40, y: 64, s: 7, d: '2.4s' },
];
const star = (x, y, s) => `M${x},${y - s} Q${x},${y} ${x + s},${y} Q${x},${y} ${x},${y + s} Q${x},${y} ${x - s},${y} Q${x},${y} ${x},${y - s}Z`;

export default function CrystalBall({ className = '' }) {
  const tiles = tilesAt(useTurn());
  return (
    <div className={`crystal-ball ${className}`} aria-hidden="true">
      <svg className="cb-chain" viewBox="0 0 10 60" preserveAspectRatio="xMidYMin meet">
        {Array.from({ length: 6 }, (_, k) => (
          k % 2
            ? <rect key={k} x="4.2" y={k * 10 + 1} width="1.6" height="9" rx=".8" fill="none" stroke="#c6ac43" strokeWidth="1" />
            : <ellipse key={k} cx="5" cy={k * 10 + 5.5} rx="2.6" ry="4.6" fill="none" stroke="#e8c86a" strokeWidth="1.1" />
        ))}
      </svg>
      <svg className="cb-ball" viewBox="-6 -10 112 116">
        <defs>
          <radialGradient id="cb-shade" cx="38%" cy="32%" r="70%">
            <stop offset="55%" stopColor="#000" stopOpacity="0" />
            <stop offset="100%" stopColor="#1a0b00" stopOpacity=".7" />
          </radialGradient>
          <radialGradient id="cb-spec" cx="34%" cy="28%" r="30%">
            <stop offset="0%" stopColor="#fffbe8" stopOpacity=".85" />
            <stop offset="100%" stopColor="#fffbe8" stopOpacity="0" />
          </radialGradient>
          <linearGradient id="cb-cap" x1="0" x2="1">
            <stop offset="0%" stopColor="#7a5a14" />
            <stop offset="45%" stopColor="#f3dc8c" />
            <stop offset="100%" stopColor="#7a5a14" />
          </linearGradient>
          <clipPath id="cb-clip"><circle cx={R} cy={R} r={R} /></clipPath>
        </defs>
        {/* the cap the chain hangs from */}
        <rect x="43" y="-9" width="14" height="10" rx="2" fill="url(#cb-cap)" />
        <rect x="40" y="-1" width="20" height="3" rx="1.5" fill="url(#cb-cap)" />
        <g clipPath="url(#cb-clip)">
          <circle cx={R} cy={R} r={R} fill="#2a1a04" />
          {tiles.map((t) => (
            <polygon key={t.key} points={t.points} fill={t.fill} stroke="#2a1a04" strokeWidth=".7" />
          ))}
          <circle cx={R} cy={R} r={R} fill="url(#cb-shade)" />
          <circle cx={R} cy={R} r={R} fill="url(#cb-spec)" />
        </g>
        <circle cx={R} cy={R} r={R - 0.4} fill="none" stroke="#5e4410" strokeWidth=".8" />
        {GLINTS.map((g) => (
          <path key={g.d} className="cb-glint" style={{ animationDelay: g.d }} d={star(g.x, g.y, g.s)} fill="#fffdf0" />
        ))}
      </svg>
    </div>
  );
}
