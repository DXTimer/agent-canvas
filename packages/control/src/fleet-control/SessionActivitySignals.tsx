import type { SVGProps } from "react";
import { Bot, Circle, Terminal } from "lucide-react";
import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Icon } from "@astryxdesign/core/Icon";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Token } from "@astryxdesign/core/Token";
import type { Session, Status } from "./types";

function SessionSpinnerIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3}>
      <circle className="session-spinner-track" cx={12} cy={12} r={7.5} />
      <circle
        className="session-spinner-arc"
        cx={12}
        cy={12}
        r={7.5}
        pathLength={100}
        strokeDasharray="37.5 62.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function sessionActivityLabel(activity: Session["activity"]) {
  if (!activity) return "";
  const count = (value: number) => `${activity.bounded ? "At least " : ""}${value}`;
  return [
    activity.main ? "Main agent working" : "",
    activity.agents
      ? `${count(activity.agents)} ${activity.agents === 1 ? "agent" : "agents"} running`
      : "",
    activity.commands
      ? `${count(activity.commands)} background ${activity.commands === 1 ? "command" : "commands"} running`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Facts already projected with the session core; no subscriptions, timers or reads per row. */
export function SessionActivitySignals({
  status,
  label,
  activity,
}: {
  status: Status;
  label: string;
  activity?: Session["activity"];
}) {
  const active = status === "progress" || status === "input" ? activity : undefined;
  const hasWork = active && (active.main || active.agents > 0 || active.commands > 0);
  return (
    <HStack className="session-activity-signals" gap={2} vAlign="center">
      {active && active.agents > 0 && (
        <HStack
          gap={1}
          vAlign="center"
          role="img"
          aria-label={`${active.bounded ? "At least " : ""}${active.agents} ${active.agents === 1 ? "agent" : "agents"} running`}
        >
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {active.bounded ? "≥" : ""}
            {active.agents}
          </Text>
          <Icon icon={Bot} size="sm" color="accent" />
        </HStack>
      )}
      {active && active.commands > 0 && (
        <HStack
          gap={1}
          vAlign="center"
          role="img"
          aria-label={`${active.bounded ? "At least " : ""}${active.commands} background ${active.commands === 1 ? "command" : "commands"} running`}
        >
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {active.bounded ? "≥" : ""}
            {active.commands}
          </Text>
          <Icon icon={Terminal} size="sm" color="accent" />
        </HStack>
      )}
      {active?.main && (
        <Icon
          icon={SessionSpinnerIcon}
          className="session-main-spinner"
          size="sm"
          color="accent"
          label="Main agent working"
          role="status"
        />
      )}
      {status === "input" ? (
        <Token label="Needs input" color="yellow" size="sm" description="Needs input" />
      ) : (
        !hasWork &&
        (status === "stopped" ? (
          <Icon icon="stop" size="sm" color="secondary" label={label} />
        ) : status === "review" ? (
          <Icon icon="check" size="sm" color="success" label={label} />
        ) : status === "done" ? (
          <Icon icon="checkDouble" size="sm" color="secondary" label={label} />
        ) : status === "idle" ? (
          <Icon icon={Circle} size="sm" color="secondary" label={label} />
        ) : status === "down" ? (
          <Icon icon="warning" size="sm" color="error" label={label} />
        ) : status === "unknown" ? (
          <Icon icon="clock" size="sm" color="secondary" label={label} />
        ) : (
          <StatusDot variant="accent" label={label} />
        ))
      )}
    </HStack>
  );
}
