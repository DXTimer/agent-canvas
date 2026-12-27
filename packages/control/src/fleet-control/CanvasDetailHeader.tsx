import { Maximize2, Minimize2, X } from "lucide-react";
import type { RefObject } from "react";
import { Icon } from "@astryxdesign/core/Icon";
import { IconButton } from "@astryxdesign/core/IconButton";
import { LayoutHeader } from "@astryxdesign/core/Layout";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { Token } from "@astryxdesign/core/Token";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasDetailHeaderProps = {
  detail: any;
  closeDetail: () => void;
  focusMode?: boolean;
  canFocus?: boolean;
  toggleFocus?: () => void;
  focusButtonRef?: RefObject<HTMLButtonElement | null>;
};

export function CanvasDetailHeader({
  detail: d,
  closeDetail,
  focusMode = false,
  canFocus = false,
  toggleFocus,
  focusButtonRef,
}: CanvasDetailHeaderProps) {
  return (
    <LayoutHeader hasDivider padding={3}>
      <HStack gap={2} vAlign="start">
        <Text type="body" weight="semibold">
          {d.glyph}
        </Text>
        <VStack gap={1}>
          <Heading level={3}>{d.title}</Heading>
          <HStack gap={1} wrap="wrap" vAlign="center">
            <Token label={d.kind} color="blue" size="sm" />
            <StatusDot variant="neutral" label={d.tool} />
          </HStack>
        </VStack>
        <StackItem size="fill" />
        {canFocus && (
          <IconButton
            ref={focusButtonRef}
            label={focusMode ? "Return to side panel" : "Open focused reader"}
            tooltip={focusMode ? "Return to side panel" : "Open focused reader"}
            variant="ghost"
            icon={<Icon icon={focusMode ? Minimize2 : Maximize2} size="sm" />}
            onClick={toggleFocus}
          />
        )}
        <IconButton
          label="Close details"
          tooltip="Close details"
          variant="ghost"
          icon={<Icon icon={X} size="sm" />}
          onClick={closeDetail}
        />
      </HStack>
    </LayoutHeader>
  );
}
