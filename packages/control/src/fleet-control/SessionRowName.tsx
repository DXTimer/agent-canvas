import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Text } from "@astryxdesign/core/Text";
import { TruncatedText } from "../ui/TruncatedText";

/** Measure on name/size changes, never on the session list's clock renders. */
export function SessionRowName({ name, title }: { name: string; title: string }) {
  const viewportRef = useRef<HTMLElement>(null);
  const textRef = useRef<HTMLElement>(null);
  const [geometry, setGeometry] = useState({ overflow: 0, steps: 6 });

  useEffect(() => {
    const viewport = viewportRef.current;
    const text = textRef.current;
    if (!viewport || !text) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const overflow = Math.max(0, text.scrollWidth - viewport.clientWidth);
        const fontSize = Number.parseFloat(getComputedStyle(text).fontSize) || 1;
        const steps = Math.max(6, Math.ceil(overflow / fontSize));
        setGeometry((previous) =>
          previous.overflow === overflow && previous.steps === steps
            ? previous
            : { overflow, steps },
        );
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(text);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [name]);

  return (
    <TruncatedText
      ref={viewportRef}
      className="session-row-name"
      data-overflow={geometry.overflow > 0 ? "true" : "false"}
      type="body"
      weight="normal"
      maxLines={0}
      textWrap="nowrap"
      title={title}
      style={
        {
          display: "block",
          flex: "1 1 0%",
          minWidth: 0,
          overflow: "hidden",
          "--session-name-overflow": `${geometry.overflow}px`,
          "--session-name-steps": geometry.steps,
        } as CSSProperties
      }
    >
      <Text ref={textRef} type="inherit" display="block" className="session-row-name-copy">
        {name}
      </Text>
    </TruncatedText>
  );
}
