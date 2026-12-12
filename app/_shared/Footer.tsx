import Image from "next/image";
import Link from "next/link";
import {
  ArrowRight,
  ArrowUpRight,
  Baby,
  Clock3,
  Heart,
  Mail,
  ShieldCheck,
} from "lucide-react";

import { Separator } from "@/components/ui/separator";
import {
  buildFooterLinks,
  GUEST_PUBLIC_NAV_SESSION,
  type PublicNavSessionState,
} from "@/lib/navigation/public-nav";
import {
  FacebookLogoIcon,
  InstagramLogoIcon,
  LinkedinLogoIcon,
  XLogoIcon,
} from "@phosphor-icons/react/dist/ssr";

const SOCIAL_LINKS = [
  {
    name: "Facebook",
    href: "https://facebook.com",
    icon: FacebookLogoIcon,
  },
  {
    name: "Instagram",
    href: "https://instagram.com",
    icon: InstagramLogoIcon,
  },
  {
    name: "X (Twitter)",
    href: "https://x.com",
    icon: XLogoIcon,
  },
  {
    name: "LinkedIn",
    href: "https://linkedin.com",
    icon: LinkedinLogoIcon,
  },
];

function FooterLink({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) {
  return (
    <Link
      href={href}
      className="group flex w-fit items-center gap-1.5 text-sm text-slate-600 transition-colors duration-200 hover:text-[#087F78] dark:text-slate-400 dark:hover:text-[#6DD6C9]"
    >
      <span>{children}</span>
      <ArrowUpRight
        size={13}
        className="opacity-0 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:opacity-100"
        aria-hidden="true"
      />
    </Link>
  );
}

export default function Footer({
  session = GUEST_PUBLIC_NAV_SESSION,
  currentYear,
}: {
  session?: PublicNavSessionState;
  currentYear: number;
}) {
  const {
    ctaHeading,
    ctaDescription,
    ctaPrimary,
    ctaSecondary,
    quickLinks,
    providerLinks,
    operationsLinks,
    legalLinks,
  } = buildFooterLinks(session);

  return (
    <footer className="w-full bg-[#F7FBFA] text-slate-800 dark:bg-[#071F20] dark:text-slate-100">
      {/* Conditional Call to Action */}
      <div className="px-4 pt-12 sm:px-6 lg:px-8">
        <div className="relative mx-auto flex max-w-7xl flex-col items-center justify-between gap-8 overflow-hidden rounded-3xl bg-[#087F78] px-6 py-10 text-white shadow-lg sm:px-10 sm:py-12 lg:flex-row lg:px-14">
          {/* Decorative circles */}
          <div className="pointer-events-none absolute -right-12 -top-20 h-56 w-56 rounded-full bg-white/10" />
          <div className="pointer-events-none absolute -bottom-24 right-1/3 h-48 w-48 rounded-full bg-[#F2A65A]/15" />

          <div className="relative z-10 max-w-2xl space-y-4 text-center lg:text-left">
            <div className="inline-flex items-center gap-2 rounded-full bg-white/15 px-4 py-2 text-xs font-semibold text-white">
              <Heart size={15} className="fill-[#F2A65A] text-[#F2A65A]" />
              {session.isProviderSignedIn && session.providerOrgName
                ? `Welcome back, ${session.providerOrgName}`
                : session.isAdminSignedIn && session.adminName
                  ? `Operations session active · ${session.adminName}`
                  : "Every little step matters"}
            </div>

            <h2 className="text-2xl font-extrabold leading-tight tracking-tight sm:text-3xl lg:text-4xl">
              {ctaHeading}
            </h2>

            <p className="max-w-xl text-sm leading-7 text-white/85 sm:text-base">
              {ctaDescription}
            </p>
          </div>

          <div className="relative z-10 flex w-full shrink-0 flex-col gap-3 sm:w-auto sm:flex-row">
            <Link
              href={ctaPrimary.href}
              className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-full bg-white px-6 text-sm font-semibold whitespace-nowrap text-[#087F78] shadow-sm transition-all outline-none select-none hover:bg-[#EAF8F5] hover:text-[#066B65] focus-visible:ring-3 focus-visible:ring-white/60 active:translate-y-px"
            >
              {ctaPrimary.title}
              <ArrowRight size={17} />
            </Link>

            <Link
              href={ctaSecondary.href}
              className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-full border border-white/70 bg-transparent px-6 text-sm font-semibold whitespace-nowrap text-white transition-all outline-none select-none hover:bg-white/15 hover:text-white focus-visible:ring-3 focus-visible:ring-white/60 active:translate-y-px"
            >
              {ctaSecondary.title}
            </Link>
          </div>
        </div>
      </div>

      {/* Main Footer */}
      <div className="mx-auto max-w-7xl px-4 pb-10 pt-14 sm:px-6 lg:px-8 lg:pt-20">
        <div className="flex flex-col gap-12 lg:flex-row lg:justify-between lg:gap-10">
          {/* Brand and Description */}
          <div className="flex w-full flex-col gap-5 lg:max-w-85">
            <Link
              href="/"
              className="inline-flex w-fit items-center"
              aria-label="Little Steps Home"
            >
              <Image
                src="/Images/logo.svg"
                alt="Little Steps - Trusted 24×7 Childcare"
                width={240}
                height={57}
                className="h-auto w-50 object-contain sm:w-56.25"
              />
            </Link>

            <p className="max-w-sm text-sm leading-7 text-slate-600 dark:text-slate-400">
              Little Steps is a childcare discovery, safeguarding, and 24×7
              booking platform connecting verified daycare centres, background-checked
              caregivers, and families.
            </p>

            {/* Highlights */}
            <div className="flex flex-wrap gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#E1F4F0] px-3 py-1.5 text-xs font-medium text-[#087F78] dark:bg-teal-950 dark:text-teal-300">
                <ShieldCheck size={14} />
                Trust &amp; Safety
              </span>

              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#FFF0DF] px-3 py-1.5 text-xs font-medium text-[#A65B16] dark:bg-orange-950 dark:text-orange-300">
                <Clock3 size={14} />
                Flexible 24×7 Care
              </span>
            </div>

            {/* Social Media Links */}
            <div className="pt-1">
              <p className="mb-3 text-xs font-semibold tracking-wider text-[#075E58] uppercase dark:text-teal-300">
                Follow Us
              </p>
              <div className="flex flex-wrap items-center gap-2.5">
                {SOCIAL_LINKS.map((social) => {
                  const Icon = social.icon;
                  return (
                    <Link
                      key={social.name}
                      href={social.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Follow Little Steps on ${social.name}`}
                      className="flex size-9 items-center justify-center rounded-full border border-[#087F78]/20 bg-white text-slate-600 shadow-2xs transition-all duration-200 hover:-translate-y-0.5 hover:border-[#087F78] hover:bg-[#087F78] hover:text-white dark:border-white/15 dark:bg-white/5 dark:text-slate-300 dark:hover:border-teal-400 dark:hover:bg-teal-500 dark:hover:text-slate-950"
                    >
                      <Icon size={18} weight="regular" />
                    </Link>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Conditional Navigation Columns */}
          <div className="flex flex-1 flex-wrap justify-between gap-x-8 gap-y-10 lg:justify-end lg:gap-x-12 xl:gap-x-16">
            {/* Quick Links */}
            <div className="flex min-w-30 flex-col gap-5">
              <h3 className="text-sm font-bold tracking-wide text-[#075E58] dark:text-teal-300">
                Quick Links
              </h3>

              <nav
                aria-label="Footer quick links"
                className="flex flex-col gap-3.5"
              >
                {quickLinks.map((link) => (
                  <FooterLink key={link.title} href={link.href}>
                    {link.title}
                  </FooterLink>
                ))}
              </nav>
            </div>

            {/* For Providers */}
            <div className="flex min-w-36.25 flex-col gap-5">
              <h3 className="text-sm font-bold tracking-wide text-[#075E58] dark:text-teal-300">
                {session.isProviderSignedIn ? "Provider Portal" : "For Providers"}
              </h3>

              <nav
                aria-label="Provider resources"
                className="flex flex-col gap-3.5"
              >
                {providerLinks.map((link) => (
                  <FooterLink key={link.title} href={link.href}>
                    {link.title}
                  </FooterLink>
                ))}
              </nav>
            </div>

            {/* Operations & Safeguarding */}
            <div
              id="contact"
              className="flex min-w-36.25 flex-col gap-5 scroll-mt-24"
            >
              <h3 className="text-sm font-bold tracking-wide text-[#075E58] dark:text-teal-300">
                {session.isAdminSignedIn
                  ? "Admin Operations"
                  : "Operations & Safety"}
              </h3>

              <nav
                aria-label="Operations and safeguarding links"
                className="flex flex-col gap-3.5"
              >
                {operationsLinks.map((link) => (
                  <FooterLink key={link.title} href={link.href}>
                    {link.title}
                  </FooterLink>
                ))}
              </nav>

              {/* Contact */}
              <div className="mt-2 flex flex-col gap-3">
                <h4 className="text-sm font-bold text-[#075E58] dark:text-teal-300">
                  Need Assistance?
                </h4>

                <a
                  href="mailto:support@littlesteps.com"
                  className="flex items-center gap-2 text-sm text-slate-600 transition-colors hover:text-[#087F78] dark:text-slate-400 dark:hover:text-teal-300"
                >
                  <Mail size={16} className="shrink-0 text-[#087F78]" />
                  support@littlesteps.com
                </a>
              </div>
            </div>
          </div>
        </div>

        {/* Bottom Separator */}
        <Separator className="my-10 bg-[#087F78]/15 dark:bg-white/15" />

        {/* Bottom Footer */}
        <div className="flex flex-col items-center justify-between gap-5 text-center sm:flex-row sm:text-left">
          <p className="text-xs leading-6 text-slate-500 dark:text-slate-400 sm:text-sm">
            © {currentYear} Little Steps. All rights reserved.
          </p>

          <nav
            className="flex flex-wrap items-center justify-center gap-x-5 gap-y-3"
            aria-label="Portal and policy links"
          >
            {legalLinks.map((link) => (
              <Link
                key={link.title}
                href={link.href}
                className="text-xs text-slate-500 transition-colors hover:text-[#087F78] dark:text-slate-400 dark:hover:text-teal-300 sm:text-sm"
              >
                {link.title}
              </Link>
            ))}
          </nav>
        </div>

        {/* Footer Note */}
        <div className="mt-8 flex items-center justify-center gap-2 text-center text-xs text-slate-500 dark:text-slate-400">
          <Baby size={15} className="text-[#F2A65A]" />
          <span>Made with care for little ones and their families.</span>
          <Heart size={14} className="fill-[#F2A65A] text-[#F2A65A]" />
        </div>
      </div>
    </footer>
  );
}
