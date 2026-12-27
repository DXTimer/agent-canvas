export type TldrawCanvasPort = {
  id: "input" | "output-green" | "output-blue";
  terminal: "start" | "end";
  semantic: "green" | "blue";
  x: number;
  y: number;
  color: string;
  label: string;
};

type CanvasCardPortOptions = {
  width: number;
  height: number;
  inputColor: string;
  hasGreenOutput: boolean;
  hasBlueOutput: boolean;
  visualFirst?: boolean;
};

const INPUT_Y = 28;
const SINGLE_OUTPUT_Y = 28;
const GREEN_OUTPUT_Y = 20;
const BLUE_OUTPUT_Y = 38;

/**
 * Connection handles describe what a card can do, not what edges it happens to
 * have already. Simple mode exposes one general-purpose handle; advanced mode
 * exposes both semantic tldraw handles.
 */
export function tldrawCanvasOutputCapabilities(advanced: boolean) {
  return {
    hasGreenOutput: advanced,
    hasBlueOutput: true,
  };
}

/**
 * Only an input with exactly one native arrow binding can be rerouted. Empty
 * inputs are drop targets, while multiply-bound inputs are intentionally
 * ambiguous, so neither should advertise a draggable interaction.
 */
export function tldrawCanvasInputPortCursor(incomingConnectionCount: number, active: boolean) {
  if (incomingConnectionCount !== 1) return "default";
  return active ? "grabbing" : "grab";
}

/**
 * Returns ports in the custom shape's local coordinate space. Their centers sit
 * on the card boundary, matching the port model used by tldraw's workflow
 * starter kit while leaving the actual connection as a native arrow/binding.
 */
export function tldrawCanvasCardPorts({
  width,
  height,
  inputColor,
  hasGreenOutput,
  hasBlueOutput,
  visualFirst = false,
}: CanvasCardPortOptions): TldrawCanvasPort[] {
  const centerY = height / 2;
  const ports: TldrawCanvasPort[] = [
    {
      id: "input",
      terminal: "end",
      semantic: "blue",
      x: 0,
      y: visualFirst ? centerY : Math.min(INPUT_Y, centerY),
      color: inputColor,
      label: "Input connection",
    },
  ];

  if (hasGreenOutput) {
    ports.push({
      id: "output-green",
      terminal: "start",
      semantic: "green",
      x: width,
      y: visualFirst
        ? hasBlueOutput
          ? centerY - 12
          : centerY
        : hasBlueOutput
          ? GREEN_OUTPUT_Y
          : Math.min(SINGLE_OUTPUT_Y, centerY),
      color: "#3fb950",
      label: "Connect output",
    });
  }

  if (hasBlueOutput) {
    ports.push({
      id: "output-blue",
      terminal: "start",
      semantic: "blue",
      x: width,
      y: visualFirst
        ? hasGreenOutput
          ? centerY + 12
          : centerY
        : hasGreenOutput
          ? BLUE_OUTPUT_Y
          : Math.min(SINGLE_OUTPUT_Y, centerY),
      color: "#4493f8",
      label: hasGreenOutput ? "Connect full context" : "Connect",
    });
  }

  return ports;
}

export function tldrawCanvasPortAnchor(
  port: Pick<TldrawCanvasPort, "x" | "y">,
  width: number,
  height: number,
) {
  return {
    x: Math.max(0.001, Math.min(0.999, port.x / width)),
    y: Math.max(0.001, Math.min(0.999, port.y / height)),
  };
}

export function tldrawCanvasArrowPlacement(
  source: { x: number; y: number },
  target: { x: number; y: number },
) {
  return {
    x: source.x,
    y: source.y,
    start: { x: 0, y: 0 },
    end: {
      x: target.x - source.x,
      y: target.y - source.y,
    },
  };
}
