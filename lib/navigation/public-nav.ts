export interface PublicNavSessionState {
  isProviderSignedIn: boolean;
  providerOrgName: string | null;
  isAdminSignedIn: boolean;
  adminName: string | null;
}

export const GUEST_PUBLIC_NAV_SESSION: PublicNavSessionState = {
  isProviderSignedIn: false,
  providerOrgName: null,
  isAdminSignedIn: false,
  adminName: null,
};

export interface NavLinkItem {
  id: string;
  title: string;
  href: string;
}

export interface NavActionItem {
  label: string;
  href: string;
  icon: "login" | "dashboard" | "shield" | "calendar" | "building";
}

export function isPortalChromeHiddenPath(pathname?: string | null): boolean {
  if (!pathname) return false;
  return (
    pathname === "/admin" ||
    pathname.startsWith("/admin/") ||
    pathname === "/provider" ||
    pathname.startsWith("/provider/") ||
    pathname === "/guardian" ||
    pathname.startsWith("/guardian/")
  );
}

/**
 * Resolves conditional public Navbar links and actions based on verified
 * Provider and Admin session states. Never exposes broken placeholder routes.
 */
export function buildNavbarLinks(session: PublicNavSessionState): {
  navLinks: NavLinkItem[];
  secondaryAction: NavActionItem;
  primaryAction: NavActionItem;
  sessionLabel: string | null;
} {
  if (session.isProviderSignedIn) {
    return {
      navLinks: [
        { id: "home", title: "Home", href: "/" },
        { id: "provider-dashboard", title: "Dashboard", href: "/provider/dashboard" },
        { id: "provider-centers", title: "My Centres", href: "/provider/centers" },
        { id: "provider-bookings", title: "Bookings", href: "/provider/bookings" },
        { id: "provider-attendance", title: "Attendance", href: "/provider/attendance" },
      ],
      secondaryAction: session.isAdminSignedIn
        ? { label: "Admin Portal", href: "/admin/dashboard", icon: "shield" }
        : { label: "Manage Centres", href: "/provider/centers", icon: "building" },
      primaryAction: {
        label: "Provider Dashboard",
        href: "/provider/dashboard",
        icon: "dashboard",
      },
      sessionLabel: session.providerOrgName
        ? `Signed in · ${session.providerOrgName}`
        : "Signed in as Provider",
    };
  }

  if (session.isAdminSignedIn) {
    return {
      navLinks: [
        { id: "home", title: "Home", href: "/" },
        { id: "admin-dashboard", title: "Dashboard", href: "/admin/dashboard" },
        { id: "admin-verifications", title: "Verifications", href: "/admin/verifications" },
        { id: "admin-bookings", title: "Bookings", href: "/admin/bookings" },
        { id: "admin-providers", title: "Providers", href: "/admin/providers" },
      ],
      secondaryAction: {
        label: "Provider Login",
        href: "/provider/login",
        icon: "building",
      },
      primaryAction: {
        label: "Admin Dashboard",
        href: "/admin/dashboard",
        icon: "shield",
      },
      sessionLabel: session.adminName
        ? `Admin · ${session.adminName}`
        : "Signed in as Admin",
    };
  }

  return {
    navLinks: [
      { id: "home", title: "Home", href: "/" },
      { id: "features", title: "24×7 Care", href: "/#features" },
      { id: "trust", title: "Trust & Safety", href: "/#trust" },
      { id: "provider-portal", title: "For Providers", href: "/provider/login" },
      { id: "contact", title: "Support", href: "/#contact" },
    ],
    secondaryAction: {
      label: "Admin Portal",
      href: "/admin/login",
      icon: "shield",
    },
    primaryAction: {
      label: "Provider Login",
      href: "/provider/login",
      icon: "login",
    },
    sessionLabel: null,
  };
}

/**
 * Resolves conditional public Footer CTA buttons and link columns based on
 * verified Provider and Admin session states.
 */
export function buildFooterLinks(session: PublicNavSessionState): {
  ctaHeading: string;
  ctaDescription: string;
  ctaPrimary: { title: string; href: string };
  ctaSecondary: { title: string; href: string };
  quickLinks: Array<{ title: string; href: string }>;
  providerLinks: Array<{ title: string; href: string }>;
  operationsLinks: Array<{ title: string; href: string }>;
  legalLinks: Array<{ title: string; href: string }>;
} {
  const ctaPrimary = session.isProviderSignedIn
    ? { title: "Open Provider Dashboard", href: "/provider/dashboard" }
    : session.isAdminSignedIn
      ? { title: "Open Admin Dashboard", href: "/admin/dashboard" }
      : { title: "Provider Portal Login", href: "/provider/login" };

  const ctaSecondary = session.isProviderSignedIn
    ? { title: "Manage Bookings", href: "/provider/bookings" }
    : session.isAdminSignedIn
      ? { title: "Review Verifications", href: "/admin/verifications" }
      : { title: "Admin Portal", href: "/admin/login" };

  const ctaHeading = session.isProviderSignedIn
    ? "Manage your centres, staff & daily attendance."
    : session.isAdminSignedIn
      ? "Monitor platform safeguarding & verifications."
      : "Trusted 24×7 childcare operations, built for safety.";

  const ctaDescription = session.isProviderSignedIn
    ? "Jump straight into live booking confirmations, caregiver shift schedules, and guardian-verified check-in/check-out."
    : session.isAdminSignedIn
      ? "Review provider, centre, and caregiver verifications, capacity integrity, and audit logs from your Admin Portal."
      : "Approved childcare providers and Little Steps safeguarding teams can access their dedicated portals below.";

  const quickLinks = [
    { title: "Home", href: "/" },
    { title: "24×7 Care Highlights", href: "/#features" },
    { title: "Trust & Safeguarding", href: "/#trust" },
    session.isProviderSignedIn
      ? { title: "Provider Settings", href: "/provider/settings" }
      : session.isAdminSignedIn
        ? { title: "Platform Settings", href: "/admin/settings" }
        : { title: "Contact Support", href: "/#contact" },
  ];

  const providerLinks = session.isProviderSignedIn
    ? [
        { title: "Provider Dashboard", href: "/provider/dashboard" },
        { title: "My Daycare Centres", href: "/provider/centers" },
        { title: "Caregivers & Shifts", href: "/provider/caregivers" },
        { title: "Bookings & Attendance", href: "/provider/bookings" },
      ]
    : [
        { title: "Provider Portal Login", href: "/provider/login" },
        { title: "Verify Provider OTP", href: "/provider/verify-otp" },
        { title: "Availability & Capacity", href: "/provider/login" },
      ];

  const operationsLinks = session.isAdminSignedIn
    ? [
        { title: "Admin Dashboard", href: "/admin/dashboard" },
        { title: "Verifications Queue", href: "/admin/verifications" },
        { title: "Booking Operations", href: "/admin/bookings" },
        { title: "Security Audit Logs", href: "/admin/audit-logs" },
      ]
    : [
        { title: "Admin Portal Login", href: "/admin/login" },
        { title: "Verify Admin OTP", href: "/admin/verify-otp" },
        { title: "Safeguarding Standards", href: "/#trust" },
      ];

  const legalLinks = [
    { title: "Trust & Safety", href: "/#trust" },
    {
      title: session.isProviderSignedIn ? "Provider Dashboard" : "Provider Login",
      href: session.isProviderSignedIn ? "/provider/dashboard" : "/provider/login",
    },
    {
      title: session.isAdminSignedIn ? "Admin Dashboard" : "Admin Login",
      href: session.isAdminSignedIn ? "/admin/dashboard" : "/admin/login",
    },
  ];

  return {
    ctaHeading,
    ctaDescription,
    ctaPrimary,
    ctaSecondary,
    quickLinks,
    providerLinks,
    operationsLinks,
    legalLinks,
  };
}
