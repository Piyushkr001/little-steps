import type { Metadata } from "next";
import { Exo_2 } from "next/font/google";
import "./globals.css";
import { PublicFooterSlot, PublicNavbarSlot } from "./_shared/PublicChrome";
import { ThemeProvider } from "@/components/theme-provider";

const exo2 = Exo_2({
  variable: "--font-exo2",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Little Steps",
  description: "Little Steps - Trusted 24×7 Childcare Platform",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${exo2.className} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
        >
          <PublicNavbarSlot />
          <div className="flex flex-1 flex-col">{children}</div>
          <PublicFooterSlot />
        </ThemeProvider>
      </body>
    </html>
  );
}
