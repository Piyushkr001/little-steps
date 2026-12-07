import { type NextRequest, NextResponse } from "next/server";
import {
  ADMIN_SESSION_COOKIE_NAME,
  PROVIDER_SESSION_COOKIE_NAME,
} from "@/server/security/crypto";

const PUBLIC_ADMIN_PATHS = new Set(["/admin/login", "/admin/verify-otp"]);
const PUBLIC_PROVIDER_PATHS = new Set([
  "/provider/login",
  "/provider/verify-otp",
  "/provider/register",
]);

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname === "/admin") {
    const sessionCookie = request.cookies.get(ADMIN_SESSION_COOKIE_NAME)?.value;
    const destination = sessionCookie ? "/admin/dashboard" : "/admin/login";
    return NextResponse.redirect(new URL(destination, request.url));
  }

  if (pathname.startsWith("/admin/") && !PUBLIC_ADMIN_PATHS.has(pathname)) {
    const sessionCookie = request.cookies.get(ADMIN_SESSION_COOKIE_NAME)?.value;
    if (!sessionCookie) {
      const loginUrl = new URL("/admin/login", request.url);
      loginUrl.searchParams.set("redirect", pathname);
      return NextResponse.redirect(loginUrl);
    }
  }

  if (pathname === "/provider") {
    const providerCookie = request.cookies.get(
      PROVIDER_SESSION_COOKIE_NAME
    )?.value;
    const destination = providerCookie
      ? "/provider/dashboard"
      : "/provider/login";
    return NextResponse.redirect(new URL(destination, request.url));
  }

  if (
    pathname.startsWith("/provider/") &&
    !PUBLIC_PROVIDER_PATHS.has(pathname)
  ) {
    const providerCookie = request.cookies.get(
      PROVIDER_SESSION_COOKIE_NAME
    )?.value;
    if (!providerCookie) {
      const loginUrl = new URL("/provider/login", request.url);
      loginUrl.searchParams.set("redirect", pathname);
      return NextResponse.redirect(loginUrl);
    }
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-ls-portal-route", "1");
  return NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
}

export const config = {
  matcher: ["/admin", "/admin/:path*", "/provider", "/provider/:path*"],
};
