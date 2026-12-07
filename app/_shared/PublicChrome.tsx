import { cacheLife } from "next/cache";
import { cookies, headers } from "next/headers";
import { connection } from "next/server";
import { cache, Suspense } from "react";
import {
  GUEST_PUBLIC_NAV_SESSION,
  type PublicNavSessionState,
} from "@/lib/navigation/public-nav";
import {
  ADMIN_SESSION_COOKIE_NAME,
  PROVIDER_SESSION_COOKIE_NAME,
} from "@/server/security/crypto";
import { validateAdminSessionToken } from "@/server/services/admin-auth.service";
import { validateProviderSessionToken } from "@/server/services/provider-auth.service";
import Footer from "./Footer";
import Navbar from "./Navbar";
import { PublicChromeGuard } from "./PublicChromeGuard";

async function getCachedCurrentYear(): Promise<number> {
  "use cache";
  cacheLife("days");
  return new Date().getFullYear();
}

const getPublicPortalNavSession = cache(
  async (): Promise<PublicNavSessionState> => {
    await connection();

    const headerStore = await headers();
    if (headerStore.get("x-ls-portal-route") === "1") {
      return GUEST_PUBLIC_NAV_SESSION;
    }

    const cookieStore = await cookies();
    const providerCookie = cookieStore.get(PROVIDER_SESSION_COOKIE_NAME)?.value;
    const adminCookie = cookieStore.get(ADMIN_SESSION_COOKIE_NAME)?.value;

    // Fast path: anonymous visitors incur zero database lookups
    if (!providerCookie && !adminCookie) {
      return GUEST_PUBLIC_NAV_SESSION;
    }

    const [provider, admin] = await Promise.all([
      providerCookie
        ? validateProviderSessionToken(providerCookie).catch(() => null)
        : Promise.resolve(null),
      adminCookie
        ? validateAdminSessionToken(adminCookie).catch(() => null)
        : Promise.resolve(null),
    ]);

    return {
      isProviderSignedIn: Boolean(provider),
      providerOrgName: provider?.organizationName ?? null,
      isAdminSignedIn: Boolean(admin),
      adminName: admin?.name ?? null,
    };
  }
);

async function DynamicPublicNavbar() {
  const session = await getPublicPortalNavSession();
  return <Navbar session={session} />;
}

async function DynamicPublicFooter({ currentYear }: { currentYear: number }) {
  const session = await getPublicPortalNavSession();
  return (
    <PublicChromeGuard>
      <Footer session={session} currentYear={currentYear} />
    </PublicChromeGuard>
  );
}

export function PublicNavbarSlot() {
  return (
    <Suspense fallback={<Navbar session={GUEST_PUBLIC_NAV_SESSION} />}>
      <DynamicPublicNavbar />
    </Suspense>
  );
}

export async function PublicFooterSlot() {
  const currentYear = await getCachedCurrentYear();
  return (
    <Suspense
      fallback={
        <PublicChromeGuard>
          <Footer
            session={GUEST_PUBLIC_NAV_SESSION}
            currentYear={currentYear}
          />
        </PublicChromeGuard>
      }
    >
      <DynamicPublicFooter currentYear={currentYear} />
    </Suspense>
  );
}
