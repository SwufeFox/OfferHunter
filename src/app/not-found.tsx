import Link from "next/link";
import { ArrowLeft } from "lucide-react";

export default function NotFound() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--md-sys-color-surface)] px-4 py-12">
      <div className="w-full max-w-md rounded-[28px] border border-[var(--md-sys-color-outline-variant)]/70 bg-[var(--md-sys-color-surface-container-lowest)] p-8 text-center shadow-sm">
        <p className="font-mono text-xs font-semibold tracking-widest text-[var(--md-sys-color-primary)]">
          404
        </p>
        <h1 className="mt-2 text-lg font-semibold text-[var(--md-sys-color-on-surface)]">
          找不到这个页面
        </h1>
        <p className="mt-2 text-xs leading-relaxed text-[var(--md-sys-color-on-surface-variant)]">
          链接可能已经变更，点击下方返回 OfferHunt 求职工作台。
        </p>
        <div className="mt-6">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-full bg-[var(--md-sys-color-primary)] px-5 py-2 text-xs font-medium text-white transition-opacity hover:opacity-90"
          >
            <ArrowLeft className="size-3.5" />
            返回工作台
          </Link>
        </div>
      </div>
    </main>
  );
}
