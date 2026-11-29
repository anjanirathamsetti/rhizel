/**
 * Background for the sign-in pages: a faint grid that fades out towards the edges, where a few small
 * squares light up and fade on slow, staggered loops (one of them in the brand coral). CSS only and
 * aria-hidden; with reduced motion the squares stay still at low opacity.
 */

const CELL = 48;
/** grid column/row offsets from the centre, loop delay (s), coral */
const BLIPS: [number, number, number, boolean?][] = [
  [-6, -4, 0],
  [5, -3, 1.2, true],
  [-8, 2, 2.6],
  [7, 3, 3.5],
  [-3, 5, 4.4],
  [2, -6, 5.3],
  [9, -1, 6.1],
  [-10, -1, 1.9],
];

export function AuthBackground() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
      <div
        className="absolute inset-0 [mask-image:radial-gradient(ellipse_65%_60%_at_50%_45%,black,transparent)]"
        style={{
          backgroundImage:
            'linear-gradient(to right, var(--border) 1px, transparent 1px), linear-gradient(to bottom, var(--border) 1px, transparent 1px)',
          backgroundSize: `${CELL}px ${CELL}px`,
          backgroundPosition: 'center center',
        }}
      >
        {BLIPS.map(([cx, cy, delay, coral]) => (
          <span
            key={`${cx}${cy}`}
            className={`rz-blip absolute size-2 ${coral ? 'bg-[#ff5a46]' : 'bg-foreground/25'}`}
            style={{
              left: `calc(50% + ${cx * CELL}px - 4px)`,
              top: `calc(50% + ${cy * CELL}px - 4px)`,
              animationDelay: `${delay}s`,
            }}
          />
        ))}
      </div>
    </div>
  );
}
