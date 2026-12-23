"use client";

interface DynamicIconProps {
  active: boolean;
  hovered: boolean;
  className?: string;
}

/**
 * 建档：档案卡片 / 人物徽章，悬停或选中时人物与边框弹跳 + 柔和填充
 */
export function ProfileBookIcon({ active, hovered, className = "size-[18px]" }: DynamicIconProps) {
  const animate = active || hovered;
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`nav-icon-svg ${className}`}
      style={{
        transform: animate
          ? `scale(1.06) rotate(${hovered && !active ? -3 : 0}deg)`
          : "scale(1) rotate(0deg)",
      }}
    >
      <rect
        x="4"
        y="3"
        width="16"
        height="18"
        rx="3"
        className="nav-icon-fill"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
      />
      <circle
        cx="12"
        cy="9.5"
        r="2.4"
        className="nav-icon-part"
        fill={active ? "currentColor" : "none"}
        style={{
          transform: animate ? "translateY(-0.6px) scale(1.08)" : "translateY(0) scale(1)",
        }}
      />
      <path
        d="M7.8 17.2c.8-2 2.4-3 4.2-3s3.4 1 4.2 3"
        className="nav-icon-part"
        style={{
          transform: animate ? "translateY(-0.4px)" : "translateY(0)",
        }}
      />
    </svg>
  );
}

/**
 * 简历：文档折角 + 文本行依次书写扫出
 */
export function ResumeDocIcon({ active, hovered, className = "size-[18px]" }: DynamicIconProps) {
  const animate = active || hovered;
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`nav-icon-svg ${className}`}
      style={{
        transform: animate
          ? `scale(1.06) translateY(${hovered && !active ? -1 : 0}px)`
          : "scale(1) translateY(0)",
      }}
    >
      <path
        d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"
        className="nav-icon-fill"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
      />
      <path
        d="M14 3v5h5"
        className="nav-icon-part"
        style={{
          transform: animate ? "scale(1.04)" : "scale(1)",
        }}
      />
      <path
        d="M9 13h6"
        pathLength={1}
        className={hovered ? "nav-icon-doc-line-1" : undefined}
      />
      <path
        d="M9 16.5h4.2"
        pathLength={1}
        className={hovered ? "nav-icon-doc-line-2" : undefined}
      />
    </svg>
  );
}

/**
 * 投递：公文包，悬停/选中时提手轻提、包身弹性微晃
 */
export function BriefcaseIcon({ active, hovered, className = "size-[18px]" }: DynamicIconProps) {
  const animate = active || hovered;
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={active ? 2 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`nav-icon-svg ${hovered ? "nav-icon-briefcase-wiggle" : ""} ${className}`}
      style={
        hovered
          ? undefined
          : {
              transform: active ? "scale(1.04)" : "scale(1)",
            }
      }
    >
      <path
        d="M9 7V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2"
        className="nav-icon-part"
        style={{
          transform: animate ? "translateY(-0.9px)" : "translateY(0)",
        }}
      />
      <rect
        x="3.5"
        y="7"
        width="17"
        height="13"
        rx="2.5"
        className="nav-icon-fill"
        fill={active ? "currentColor" : "none"}
        fillOpacity={active ? 0.14 : 0}
      />
      <path
        d="M3.5 12.2h17"
        className="nav-icon-opacity"
        style={{ opacity: active ? 0.85 : 0.6 }}
      />
    </svg>
  );
}
