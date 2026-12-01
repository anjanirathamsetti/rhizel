'use client';
import { useState } from 'react';
import { Check } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/** Building blocks shared by the Settings and Admin pages. */

/** Page body for every Settings and Admin page: one 76rem column, centred. */
export function SettingsPage({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn('mx-auto w-full max-w-[76rem] space-y-6 px-6 py-8', className)}>{children}</div>;
}

/**
 * A settings group. On wide screens the title and description sit in a left column and the card
 * holds the controls; on narrow screens they stack above the card.
 */
export function Section({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <section className="grid gap-3 lg:grid-cols-[16rem_minmax(0,1fr)] lg:gap-10">
      <header className="lg:pt-1">
        <h2 className="text-sm font-semibold">{title}</h2>
        {description && <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{description}</p>}
      </header>
      <Card className="overflow-hidden">
        <div className="space-y-5 px-5 py-5">{children}</div>
        {footer && <div className="flex items-center justify-end gap-2 border-t bg-muted/30 px-5 py-3">{footer}</div>}
      </Card>
    </section>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5 sm:grid-cols-[220px_minmax(0,1fr)] sm:items-center sm:gap-8">
      <div>
        <div className="text-sm font-medium">{label}</div>
        {hint && <div className="text-xs text-muted-foreground">{hint}</div>}
      </div>
      <div>{children}</div>
    </div>
  );
}

export function useSaved() {
  const [saved, setSaved] = useState(false);
  const flash = () => {
    setSaved(true);
    setTimeout(() => setSaved(false), 1600);
  };
  return [saved, flash] as const;
}

export function SavedNote({ show }: { show: boolean }) {
  return (
    <span className={cn('mr-auto flex items-center gap-1 text-xs text-success transition-opacity', show ? 'opacity-100' : 'opacity-0')}>
      <Check className="size-3.5" /> Saved
    </span>
  );
}
