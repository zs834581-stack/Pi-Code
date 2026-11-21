"use client";

/** 群聊头像：按各家官方品牌色 + 官方图标渲染，未识别的角色退回首字。 */

import type { CSSProperties, ReactNode } from "react";
import { resolveAgentBrand } from "@/lib/agent-brand.ts";
import type { ChatSpeaker } from "@/lib/group-chat.ts";

interface Props {
  speaker?: ChatSpeaker | null;
  size?: number;
  className?: string;
  onClick?: () => void;
  title?: string;
}

export function AgentAvatar({ speaker, size = 34, className, onClick, title }: Props) {
  const brand = resolveAgentBrand(speaker);
  const style: CSSProperties = {
    width: size,
    height: size,
    background: brand.background,
    color: brand.foreground,
    // 浅底品牌用内描边，避免覆盖成员头像的白色分隔边。
    ...(brand.border ? { boxShadow: `inset 0 0 0 1px ${brand.border}` } : {}),
  };
  const content: ReactNode = brand.symbol ? (
    <svg
      width={Math.round(size * 0.58)}
      height={Math.round(size * 0.58)}
      viewBox="0 0 24 24"
      fill={brand.monochrome === false ? undefined : "currentColor"}
      aria-hidden="true"
    >
      <use href={`/provider-icons.svg#${brand.symbol}`} />
    </svg>
  ) : (
    <span className="gc-avatar-text" style={{ fontSize: Math.round(size * 0.4) }}>
      {brand.initials ?? "?"}
    </span>
  );
  const classes = `gc-avatar${className ? ` ${className}` : ""}`;
  const label = title ?? brand.label;

  if (onClick) {
    return (
      <button type="button" className={classes} style={style} onClick={onClick} title={label} aria-label={label}>
        {content}
      </button>
    );
  }
  return <span className={classes} style={style} title={label} aria-label={label}>{content}</span>;
}
