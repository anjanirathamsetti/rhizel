import { redirect } from 'next/navigation';

export default async function LegacyRunRoute({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  redirect(`/ai/agents/runs/${encodeURIComponent(id)}`);
}
