import { Logo } from '@/components/brand/logo';
import { AuthBackground } from '@/features/auth/auth-background';

export const dynamic = 'force-dynamic';

/** Shell for the sign-in, first-run and change-password pages: a centred form on a quiet animated grid. */
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center bg-background px-6 py-12">
      <AuthBackground />
      <div className="rz-form-in relative w-full max-w-[380px]">
        <div className="mb-10 flex justify-center">
          <Logo markClassName="size-8" wordmarkClassName="text-xl" />
        </div>
        {children}
      </div>
      <p className="absolute inset-x-0 bottom-6 text-center text-xs text-muted-foreground">
        Function-level tracing for Node.js and Python backends
      </p>
    </div>
  );
}
