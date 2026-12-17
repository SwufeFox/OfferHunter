import type { Metadata } from "next";
import { JetBrains_Mono, Newsreader, Roboto_Flex } from "next/font/google";
import { MaterialProvider } from "@/components/material/MaterialProvider";
import "./globals.css";

const robotoFlex = Roboto_Flex({
  subsets: ["latin"],
  variable: "--font-m3-brand",
  display: "swap",
});

const newsreader = Newsreader({
  subsets: ["latin"],
  variable: "--font-editorial-serif",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono-code",
  display: "swap",
});

export const metadata: Metadata = {
  title: "OfferHunt 求职工作台",
  description: "整理个人经历，按目标岗位修改简历，跟进投递进度。",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="zh-CN"
      suppressHydrationWarning
      className={`${robotoFlex.variable} ${newsreader.variable} ${jetbrainsMono.variable} scroll-smooth`}
    >
      <head>
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=Material+Symbols+Rounded:opsz,wght,FILL,GRAD@20..48,400..600,0..1,-50..200"
        />
      </head>
      <body className="min-h-screen antialiased">
        <MaterialProvider>{children}</MaterialProvider>
      </body>
    </html>
  );
}
