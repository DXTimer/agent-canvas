import React from "react";
import { css } from "./css";

// Element with a base style plus a hover style (the design's `style-hover`).
type HovProps = {
  as?: keyof React.JSX.IntrinsicElements;
  style: string;
  hov?: string;
  children?: React.ReactNode;
} & Record<string, unknown>;

export function Hov({
  as = "div",
  style,
  hov,
  children,
  onMouseEnter,
  onMouseLeave,
  ...rest
}: HovProps) {
  const [over, setOver] = React.useState(false);
  const Tag = as as React.ElementType;
  const handleMouseEnter = onMouseEnter as React.MouseEventHandler | undefined;
  const handleMouseLeave = onMouseLeave as React.MouseEventHandler | undefined;
  const baseStyle = css(style);
  const renderedStyle = mergeHoverStyle(baseStyle, over && hov ? css(hov) : undefined);

  return (
    <Tag
      {...rest}
      style={renderedStyle}
      onMouseEnter={(event: React.MouseEvent) => {
        setOver(true);
        handleMouseEnter?.(event);
      }}
      onMouseLeave={(event: React.MouseEvent) => {
        setOver(false);
        handleMouseLeave?.(event);
      }}
    >
      {children}
    </Tag>
  );
}

export function mergeHoverStyle(
  base: React.CSSProperties,
  hover: React.CSSProperties | undefined,
): React.CSSProperties {
  if (!hover) return base;
  if (base.border !== undefined && hover.borderColor !== undefined) {
    const { borderColor, ...hoverWithoutBorderColor } = hover;
    return {
      ...base,
      ...hoverWithoutBorderColor,
      border: borderWithColor(base.border, borderColor),
    };
  }
  return { ...base, ...hover };
}

function borderWithColor(
  border: React.CSSProperties["border"],
  color: React.CSSProperties["borderColor"],
) {
  const match = String(border).match(/^(\S+\s+\S+)\s+.+$/);
  return match ? `${match[1]} ${String(color)}` : border;
}
