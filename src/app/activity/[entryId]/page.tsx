import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";

import { PaymentJourneyView } from "@/components/payment-journey";
import { AUTH_COOKIE_KEY, verifySessionToken } from "@/lib/auth/session";
import { isSessionRevoked } from "@/lib/auth/session-revocation";
import { getPaymentJourney } from "@/lib/storage/payment-journey-store";

export default async function PaymentJourneyPage({ params }: { params: Promise<{ entryId: string }> }) {
  const { entryId } = await params;

  // Same session rules as /activity: a logged-out token still verifies, so the
  // revocation store is asked before anything is read for this user.
  const sessionToken = (await cookies()).get(AUTH_COOKIE_KEY)?.value;
  const session = sessionToken ? verifySessionToken(sessionToken) : null;
  if (!session || (await isSessionRevoked(session.sid))) {
    notFound();
  }

  // Another user's decision and an unknown id give the same answer.
  const journey = await getPaymentJourney(session.userId, entryId);
  if (!journey) {
    notFound();
  }

  return (
    <div className="container mx-auto p-4">
      <Link href="/activity" className="text-sm underline underline-offset-4">
        Back to activity
      </Link>
      <h1 className="mb-6 mt-2 text-2xl font-bold">Payment journey</h1>
      <PaymentJourneyView journey={journey} />
    </div>
  );
}
