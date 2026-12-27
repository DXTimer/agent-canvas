import logoUrl from "../assets/agent-canvas-logo.png";

export function AgentCanvasLogo({
  size = "small",
  decorative = false,
}: {
  size?: "small" | "large";
  decorative?: boolean;
}) {
  const dimension = size === "large" ? "calc(var(--spacing-12) * 2)" : "var(--spacing-8)";
  return (
    <img
      src={logoUrl}
      alt={decorative ? "" : "Agent Canvas"}
      aria-hidden={decorative || undefined}
      draggable={false}
      style={{ width: dimension, height: dimension, flexShrink: 0, objectFit: "contain" }}
    />
  );
}
