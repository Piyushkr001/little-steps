"use client";

import { usePathname } from "next/navigation";
import { isPortalChromeHiddenPath } from "@/lib/navigation/public-nav";

export function PublicChromeGuard({
  children,
}: {
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  if (isPortalChromeHiddenPath(pathname)) {
    return null;
  }
  return <>{children}</>;
}
