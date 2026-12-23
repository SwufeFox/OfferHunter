import type { Metadata, Viewport } from "next";
import { JetBrains_Mono, Newsreader, Roboto_Flex } from "next/font/google";
import { MotionPreferenceProvider } from "@/components/app/MotionPreferenceProvider";
import { MaterialProvider } from "@/components/material/MaterialProvider";
import { LiveAnnouncerProvider } from "@/components/ui/LiveAnnouncer";
import "./globals.css";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

const robotoFlex = Roboto_Flex({
  subsets: ["latin"],
  variable: "--font-m3-brand",
  display: "swap",
});

const newsreader = Newsreader({
  subsets: ["latin"],
  variable: "--font-editorial-serif",
  display: "swap",
  preload: false,
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-mono-code",
  display: "swap",
  preload: false,
});

export const metadata: Metadata = {
  title: "OfferHunt · AI 校招与实习求职工作台",
  description:
    "专为大学生与工程师打造的 AI 求职工作台：零散素材建档、STAR 深度复盘、A4 视觉定制简历、国内大厂与独立团队真实岗位开猎与一键打招呼攻略。",
  openGraph: {
    title: "OfferHunt · AI 校招与实习求职工作台",
    description:
      "上传旧简历或 GitHub 链接，AI 帮你深挖经历、定制一页 A4 简历、实时抓取真实校招/实习岗位并生成投递话术。",
    type: "website",
    locale: "zh_CN",
  },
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
      <body className="min-h-dvh antialiased">
        <MaterialProvider>
          <MotionPreferenceProvider>
            <LiveAnnouncerProvider>{children}</LiveAnnouncerProvider>
          </MotionPreferenceProvider>
        </MaterialProvider>
      </body>
    </html>
  );
}
