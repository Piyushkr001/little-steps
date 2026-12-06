"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import {
  Bell,
  Building2,
  CalendarCheck2,
  CalendarClock,
  ClipboardCheck,
  LayoutDashboard,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  ShieldCheck,
  UserCheck,
  Users,
} from "lucide-react";

import { ModeToggle } from "@/app/_shared/ModeToggle";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { providerAuthApi } from "@/lib/api/provider-api";
import type { AuthenticatedProvider } from "@/lib/provider/types";

const PROVIDER_NAV_ITEMS = [
  { title: "Dashboard", href: "/provider/dashboard", icon: LayoutDashboard },
  { title: "Centres", href: "/provider/centers", icon: Building2 },
  { title: "Caregivers", href: "/provider/caregivers", icon: Users },
  { title: "Availability", href: "/provider/availability", icon: CalendarClock },
  { title: "Bookings", href: "/provider/bookings", icon: CalendarCheck2 },
  { title: "Attendance", href: "/provider/attendance", icon: ClipboardCheck },
  { title: "Notifications", href: "/provider/notifications", icon: Bell },
  { title: "Profile", href: "/provider/profile", icon: UserCheck },
  { title: "Settings", href: "/provider/settings", icon: Settings },
];

export function ProviderPortalShell({
  provider,
  children,
}: {
  provider: AuthenticatedProvider;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);

  const initials = provider.name
    .split(" ")
    .map((part) => part.charAt(0).toUpperCase())
    .slice(0, 2)
    .join("");

  const handleLogout = async () => {
    setLoggingOut(true);
    try {
      await providerAuthApi.logout();
    } catch {
      // Redirect even if cookie was already cleared
    } finally {
      router.replace("/provider/login");
      setLoggingOut(false);
    }
  };

  const renderNavLinks = (collapsed = false, onNavigate?: () => void) => (
    <nav className="flex flex-1 flex-col gap-1 px-3 py-4" aria-label="Provider Portal navigation">
      {PROVIDER_NAV_ITEMS.map((item) => {
        const Icon = item.icon;
        const active =
          pathname === item.href || pathname.startsWith(`${item.href}/`);
        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavigate}
            className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${
              active
                ? "bg-[#087F78] text-white shadow-sm"
                : "text-slate-700 hover:bg-[#EAF8F5] hover:text-[#087F78] dark:text-slate-200 dark:hover:bg-teal-950/50"
            }`}
          >
            <Icon className="size-4 shrink-0" />
            {!collapsed && <span className="truncate">{item.title}</span>}
          </Link>
        );
      })}
    </nav>
  );

  return (
    <div className="flex min-h-screen w-full bg-[#F6FBF9] dark:bg-background">
      {/* Desktop Sidebar */}
      <aside
        className={`hidden flex-col border-r border-[#d7ece8] bg-white transition-all duration-200 dark:border-border dark:bg-card lg:flex ${
          sidebarCollapsed ? "w-20" : "w-64"
        }`}
      >
        <div className="flex h-16 items-center justify-between border-b border-[#d7ece8] px-4 dark:border-border">
          {!sidebarCollapsed && (
            <Link
              href="/provider/dashboard"
              className="flex flex-col leading-tight"
            >
              <span className="text-base font-extrabold text-[#087F78]">
                Little Steps
              </span>
              <span className="text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
                Provider Portal
              </span>
            </Link>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setSidebarCollapsed((v) => !v)}
            aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="size-4" />
            ) : (
              <PanelLeftClose className="size-4" />
            )}
          </Button>
        </div>

        {renderNavLinks(sidebarCollapsed)}

        <div className="border-t border-[#d7ece8] p-3 dark:border-border">
          <Button
            type="button"
            variant="ghost"
            disabled={loggingOut}
            onClick={handleLogout}
            className="w-full justify-start gap-2.5 text-slate-600 hover:bg-red-50 hover:text-red-700 dark:text-slate-300"
          >
            <LogOut className="size-4 shrink-0" />
            {!sidebarCollapsed && (
              <span>{loggingOut ? "Signing out..." : "Sign Out"}</span>
            )}
          </Button>
        </div>
      </aside>

      {/* Mobile Navigation Drawer */}
      <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
        <SheetContent side="left" className="w-72 p-0">
          <SheetHeader className="border-b px-4 py-4 text-left">
            <SheetTitle className="text-[#087F78]">
              Little Steps Provider
            </SheetTitle>
            <SheetDescription className="truncate">
              {provider.organizationName}
            </SheetDescription>
          </SheetHeader>
          {renderNavLinks(false, () => setMobileMenuOpen(false))}
          <div className="border-t p-3">
            <Button
              type="button"
              variant="outline"
              disabled={loggingOut}
              onClick={handleLogout}
              className="w-full gap-2 text-red-700"
            >
              <LogOut className="size-4" />
              {loggingOut ? "Signing out..." : "Sign Out"}
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-16 items-center justify-between border-b border-[#d7ece8] bg-white/95 px-4 backdrop-blur dark:border-border dark:bg-card/95 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="lg:hidden"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open provider menu"
            >
              <Menu className="size-5" />
            </Button>

            <div className="min-w-0">
              <p className="truncate text-sm font-bold text-slate-900 dark:text-foreground">
                {provider.organizationName}
              </p>
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <Badge className="gap-1 bg-[#EAF8F5] text-[10px] font-semibold text-[#087F78] hover:bg-[#EAF8F5]">
                  <ShieldCheck className="size-3" />
                  {provider.verificationStatus}
                </Badge>
                <span className="hidden truncate sm:inline">
                  Reg #{provider.registrationNumber}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <ModeToggle />
            <div className="flex items-center gap-2 rounded-full border border-[#d7ece8] bg-[#F6FBF9] py-1 pr-3 pl-1 dark:border-border dark:bg-muted">
              <Avatar className="size-7">
                <AvatarFallback className="bg-[#087F78] text-xs font-bold text-white">
                  {initials || "PR"}
                </AvatarFallback>
              </Avatar>
              <span className="hidden max-w-35 truncate text-xs font-semibold text-slate-700 dark:text-foreground sm:inline">
                {provider.name}
              </span>
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-7xl flex-1 p-4 sm:p-6">
          {children}
        </main>
      </div>
    </div>
  );
}
