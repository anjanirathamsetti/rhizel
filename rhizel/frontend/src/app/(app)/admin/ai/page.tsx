import { redirect } from 'next/navigation';

/** The model settings moved to the AI area. */
export default function LegacyAiSettings() {
  redirect('/ai/models');
}
