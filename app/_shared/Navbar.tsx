"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  Building2,
  CalendarCheck2,
  LayoutDashboard,
  Menu,
  ShieldCheck,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import {
  buildNavbarLinks,
  GUEST_PUBLIC_NAV_SESSION,
  isPortalChromeHiddenPath,
  type NavActionItem,
  type PublicNavSessionState,
} from "@/lib/navigation/public-nav";
import { SignInIcon } from "@phosphor-icons/react";
import { ModeToggle } from "./ModeToggle";

const PROVIDER_CSRF_COOKIE = "ls_provider_csrf";
const ADMIN_CSRF_COOKIE = "ls_admin_csrf";

function hasClientCookie(name: string): boolean {
  if (typeof document === "undefined") return false;
  return document.cookie
    .split(";")
    .some((part) => part.trim().startsWith(`${name}=`));
}

function ActionIcon({ icon }: { icon: NavActionItem["icon"] }) {
  switch (icon) {
    case "dashboard":
      return <LayoutDashboard className="size-4" />;
    case "shield":
      return <ShieldCheck className="size-4" />;
    case "calendar":
      return <CalendarCheck2 className="size-4" />;
    case "building":
      return <Building2 className="size-4" />;
    case "login":
    default:
      return <SignInIcon className="size-4" />;
  }
}

export default function Navbar({
  session = GUEST_PUBLIC_NAV_SESSION,
}: {
  session?: PublicNavSessionState;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);
  const refreshedForPathRef = useRef<string | null>(null);

  const isHidden = isPortalChromeHiddenPath(pathname);

  // Sync server-verified session after client-side soft navigations back from /provider or /admin
  useEffect(() => {
    if (isHidden) return;
    const hasProviderHint = hasClientCookie(PROVIDER_CSRF_COOKIE);
    const hasAdminHint = hasClientCookie(ADMIN_CSRF_COOKIE);
    const mismatch =
      hasProviderHint !== session.isProviderSignedIn ||
      hasAdminHint !== session.isAdminSignedIn;

    if (mismatch && refreshedForPathRef.current !== pathname) {
      refreshedForPathRef.current = pathname ?? "/";
      router.refresh();
    }
  }, [
    isHidden,
    pathname,
    router,
    session.isAdminSignedIn,
    session.isProviderSignedIn,
  ]);

  if (isHidden) {
    return null;
  }

  const { navLinks, secondaryAction, primaryAction, sessionLabel } =
    buildNavbarLinks(session);

  const isActive = (href: string) => {
    if (href === "/") return pathname === "/";
    if (href.startsWith("/#")) return false;
    return pathname === href || pathname?.startsWith(`${href}/`);
  };

  return (
    <header className="sticky top-0 z-50 w-full border-b border-slate-200/70 bg-white/95 shadow-sm backdrop-blur-xl dark:border-border dark:bg-background/95">
      <div className="mx-auto flex h-20 max-w-7xl items-center justify-between gap-4 px-4 sm:px-6 lg:px-8">
        {/* Brand Logo */}
        <Link
          href="/"
          className="flex shrink-0 items-center"
          aria-label="Little Steps - Home"
        >
          <Image
            src="/Images/logo.svg"
            alt="Little Steps - Trusted 24×7 Childcare"
            width={220}
            height={52}
            preload
            className="h-auto w-43.75 object-contain sm:w-51.25 xl:w-55"
          />
        </Link>

        {/* Desktop Navigation */}
        <nav
          className="hidden items-center gap-5 lg:flex xl:gap-8"
          aria-label="Main navigation"
        >
          {navLinks.map((link) => (
            <Link
              key={link.id}
              href={link.href}
              aria-current={isActive(link.href) ? "page" : undefined}
              className={`relative py-2 text-sm font-medium transition-colors duration-200 ${
                isActive(link.href)
                  ? "text-[#087F78]"
                  : "text-slate-600 hover:text-[#087F78] dark:text-muted-foreground dark:hover:text-[#087F78]"
              }`}
            >
              {link.title}

              {isActive(link.href) && (
                <span className="absolute right-0 bottom-0 left-0 h-0.5 rounded-full bg-[#087F78]" />
              )}
            </Link>
          ))}
        </nav>

        {/* Desktop Conditional Portal Actions & Theme Toggle */}
        <div className="hidden shrink-0 items-center gap-3 lg:flex">
          <ModeToggle />

          <Button
            variant="outline"
            size="default"
            nativeButton={false}
            render={<Link href={secondaryAction.href} />}
            className="gap-1.5 rounded-full border-[#087F78] px-4 text-[#087F78] hover:bg-[#EAF8F5] hover:text-[#087F78]"
          >
            <ActionIcon icon={secondaryAction.icon} />
            {secondaryAction.label}
          </Button>

          <Button
            size="default"
            nativeButton={false}
            render={<Link href={primaryAction.href} />}
            className="gap-2 rounded-full bg-[#087F78] px-5 text-white shadow-sm hover:bg-[#066B65]"
          >
            {primaryAction.label}
            <ActionIcon icon={primaryAction.icon} />
          </Button>
        </div>

        {/* Mobile Theme Toggle & Menu Button */}
        <div className="flex shrink-0 items-center gap-2 lg:hidden">
          <ModeToggle />

          <Button
            variant="ghost"
            size="icon"
            className="text-[#087F78] hover:bg-[#EAF8F5]"
            aria-label="Open navigation menu"
            aria-expanded={menuOpen}
            aria-controls="mobile-navigation"
            onClick={() => setMenuOpen(true)}
          >
            <Menu className="size-6" />
          </Button>
        </div>

        {/* Mobile Navigation Sheet */}
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetContent
            side="right"
            id="mobile-navigation"
            className="flex w-[85vw] max-w-sm flex-col bg-background p-6 sm:max-w-sm"
          >
            <SheetHeader className="space-y-2 px-0 text-left">
              <SheetTitle className="text-xl font-bold text-[#087F78]">
                Little Steps
              </SheetTitle>
              <SheetDescription>
                {sessionLabel ?? "Trusted 24×7 Childcare Platform"}
              </SheetDescription>
            </SheetHeader>

            {/* Mobile Navigation Links */}
            <nav
              className="mt-8 flex flex-col gap-2"
              aria-label="Mobile navigation"
            >
              {navLinks.map((link) => (
                <Link
                  key={link.id}
                  href={link.href}
                  onClick={() => setMenuOpen(false)}
                  aria-current={isActive(link.href) ? "page" : undefined}
                  className={`rounded-xl px-4 py-3 text-base font-medium transition-colors ${
                    isActive(link.href)
                      ? "bg-[#EAF8F5] text-[#087F78]"
                      : "text-foreground hover:bg-muted hover:text-[#087F78]"
                  }`}
                >
                  {link.title}
                </Link>
              ))}
            </nav>

            {/* Mobile Conditional Portal Buttons */}
            <div className="mt-auto flex flex-col gap-3 border-t pt-6">
              <Button
                variant="outline"
                size="lg"
                nativeButton={false}
                render={
                  <Link
                    href={secondaryAction.href}
                    onClick={() => setMenuOpen(false)}
                  />
                }
                className="w-full gap-2 rounded-full border-[#087F78] text-[#087F78] hover:bg-[#EAF8F5] hover:text-[#087F78]"
              >
                <ActionIcon icon={secondaryAction.icon} />
                {secondaryAction.label}
              </Button>

              <Button
                size="lg"
                nativeButton={false}
                render={
                  <Link
                    href={primaryAction.href}
                    onClick={() => setMenuOpen(false)}
                  />
                }
                className="w-full gap-2 rounded-full bg-[#087F78] text-white hover:bg-[#066B65]"
              >
                {primaryAction.label}
                <ActionIcon icon={primaryAction.icon} />
              </Button>

              <p className="mt-3 text-center text-xs text-muted-foreground">
                Safe care. Happy little steps.
              </p>
            </div>
          </SheetContent>
        </Sheet>
      </div>
    </header>
  );
}
