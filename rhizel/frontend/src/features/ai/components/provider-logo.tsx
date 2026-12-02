import type { AiProvider } from '@rhizel/shared/api-types';
import { cn } from '@/lib/utils';

/** Official provider marks, served from /public/brand/providers. */
const LOGOS: Record<AiProvider, { src: string; alt: string; tile?: string }> = {
  bedrock: { src: '/brand/providers/bedrock.svg', alt: 'Amazon Bedrock' },
  vertex: { src: '/brand/providers/vertex-ai.svg', alt: 'Google Vertex AI' },
  // the Bifrost mark is a black tile with a white symbol; it fills its tile
  bifrost: { src: '/brand/providers/bifrost.png', alt: 'Bifrost', tile: 'p-0 overflow-hidden' },
};

export function ProviderLogo({ provider, className }: { provider: AiProvider; className?: string }) {
  const l = LOGOS[provider];
  return (
    <span
      className={cn(
        'grid size-10 shrink-0 place-items-center rounded-lg border bg-white p-1.5 shadow-xs dark:bg-white/95',
        l.tile,
        className,
      )}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- static brand marks, no optimisation needed */}
      <img src={l.src} alt={l.alt} className="size-full object-contain" draggable={false} />
    </span>
  );
}
