import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { PROVIDER_SESSION_COOKIE_NAME } from "@/server/security/crypto";
import { validateProviderSessionToken } from "@/server/services/provider-auth.service";
import { ProviderPortalShell } from "./_components/ProviderPortalShell";

export const instant = false;

async function AuthenticatedProviderGate({
  children,
}: {
  children: React.ReactNode;
}) {
  await connection();
  const cookieStore = await cookies();
  const rawSession = cookieStore.get(PROVIDER_SESSION_COOKIE_NAME)?.value;
  const provider = await validateProviderSessionToken(rawSession);

  if (!provider) {
    redirect("/provider/login");
  }

  return (
    <ProviderPortalShell provider={provider}>{children}</ProviderPortalShell>
  );
}

export default function ProviderPortalLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#F6FBF9] text-sm font-medium text-[#087F78] dark:bg-background">
          Verifying provider session...
        </div>
      }
    >
      <AuthenticatedProviderGate>{children}</AuthenticatedProviderGate>
    </Suspense>
  );
}
