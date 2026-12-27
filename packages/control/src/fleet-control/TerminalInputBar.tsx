import React from "react";
import { Button } from "@astryxdesign/core/Button";
import { LayoutFooter } from "@astryxdesign/core/Layout";
import { HStack, StackItem } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { VStack } from "@astryxdesign/core/Stack";
import * as api from "../data/client";
import { SessionCodingComposer } from "./SessionCodingComposer";
import { SessionRelocationUnavailable } from "./SessionRelocationUnavailable";

/* eslint-disable @typescript-eslint/no-explicit-any */

const TERMINAL_BUTTONS = [
  {
    label: "↑",
    title: "Move selection up",
    request: { key: "arrow_up" as const, label: "Arrow Up" },
  },
  {
    label: "↓",
    title: "Move selection down",
    request: { key: "arrow_down" as const, label: "Arrow Down" },
  },
  { label: "enter", title: "Submit selection", request: { key: "enter" as const } },
  { label: "esc", title: "Cancel prompt", request: { key: "escape" as const } },
  { label: "tab", title: "Amend prompt", request: { input: "\t", label: "Tab" } },
  {
    label: "shift+tab",
    title: "Allow all edits",
    request: { input: "\x1b[Z", label: "Shift+Tab" },
  },
  { label: "1", title: "Choose option 1", request: { input: "1\r", label: "1 then Enter" } },
  { label: "2", title: "Choose option 2", request: { input: "2\r", label: "2 then Enter" } },
  { label: "3", title: "Choose option 3", request: { input: "3\r", label: "3 then Enter" } },
];

type TerminalInputBarOptions = {
  sel: any;
};

export function TerminalInputBar({ sel }: TerminalInputBarOptions) {
  return <SessionTerminalInputBar key={sel.id} sel={sel} />;
}

function SessionTerminalInputBar({ sel }: TerminalInputBarOptions) {
  const narrow = useMediaQuery("(max-width: 767px)");
  const terminalInput = (request: Parameters<typeof api.terminalInput>[1]) => {
    void api.terminalInput(sel.id, request).catch((error) => {
      console.error("terminal input failed", error);
    });
  };

  if (sel.mutationsDisabled) {
    return (
      <LayoutFooter hasDivider padding={0}>
        <SessionRelocationUnavailable sel={sel} />
      </LayoutFooter>
    );
  }

  if (sel.hasTerminal && sel.live) {
    return (
      <LayoutFooter hasDivider padding={2}>
        <HStack gap={1} vAlign="center" wrap="wrap">
          <StatusDot variant="success" label={sel.attachmentLabel || "PTY live"} />
          {TERMINAL_BUTTONS.map((button) => (
            <Button
              key={button.label}
              label={button.label}
              tooltip={button.title}
              variant="secondary"
              size="sm"
              onMouseDown={(event: React.MouseEvent<HTMLButtonElement>) => event.preventDefault()}
              onClick={() => terminalInput(button.request)}
            />
          ))}
          <StackItem size="fill" />
          <Text type="supporting" color="secondary">
            ↵ focuses the terminal
          </Text>
        </HStack>
      </LayoutFooter>
    );
  }

  return (
    <LayoutFooter hasDivider padding={0}>
      <VStack paddingInline={narrow ? 4 : 6} paddingBlock={4} gap={2}>
        <SessionCodingComposer sel={sel} />
      </VStack>
    </LayoutFooter>
  );
}
