import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@earendil-works/pi-ai",
    "@earendil-works/pi-agent-core",
    "unpdf",
    "mammoth",
    "playwright-core",
    "sharp",
  ],
};

export default nextConfig;
