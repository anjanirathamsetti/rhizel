import { cn } from '@/lib/utils';

/** Coral accent of the Rhizel mark (the focused call). */
export const BRAND_ACCENT = '#ff5a46';

/**
 * Rhizel "scan hub" mark: corner brackets frame the trace like an X-ray view; the lit centre node is
 * the call in focus, connected to four calls around it. Drawn on a 16-unit grid (2-unit brackets
 * and nodes, 4-unit focus node), so every edge lands on whole pixels at 16 and 32 px. Ink follows
 * `currentColor`, so the mark adapts to light and dark.
 */
const INK_RECTS: [number, number, number, number][] = [
  // corner brackets
  [0, 0, 5, 2],
  [0, 0, 2, 5],
  [11, 0, 5, 2],
  [14, 0, 2, 5],
  [0, 14, 5, 2],
  [0, 11, 2, 5],
  [11, 14, 5, 2],
  [14, 11, 2, 5],
  // connected calls
  [3, 3, 2, 2],
  [11, 3, 2, 2],
  [3, 11, 2, 2],
  [11, 11, 2, 2],
];

/**
 * `crisp` snaps edges to whole pixels; use it at 16/32/48 px. At other sizes (e.g. 24 px) leave it
 * off so the grid units, which fall on half pixels, render evenly.
 */
export function LogoMark({ className, title, crisp = true }: { className?: string; title?: string; crisp?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      shapeRendering={crisp ? 'crispEdges' : 'geometricPrecision'}
      className={cn('shrink-0', className)}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {INK_RECTS.map(([x, y, w, h]) => (
        <rect key={`${x}-${y}-${w}`} x={x} y={y} width={w} height={h} fill="currentColor" />
      ))}
      <rect x={6} y={6} width={4} height={4} fill={BRAND_ACCENT} />
    </svg>
  );
}

/** The "Rhizel" wordmark: Geist 500 with tight tracking, as in the brand lockup. */
export function Wordmark({ className }: { className?: string }) {
  return <span className={cn('font-sans font-medium tracking-[-0.045em]', className)}>Rhizel</span>;
}

/** Symbol + wordmark lockup. */
export function Logo({
  className,
  markClassName,
  wordmarkClassName,
}: {
  className?: string;
  markClassName?: string;
  wordmarkClassName?: string;
}) {
  return (
    <span className={cn('inline-flex items-center gap-2', className)}>
      <LogoMark className={cn('size-8', markClassName)} />
      <Wordmark className={wordmarkClassName} />
    </span>
  );
}
