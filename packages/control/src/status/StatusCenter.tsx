import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Banner } from "@astryxdesign/core/Banner";
import { Badge } from "@astryxdesign/core/Badge";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";
import { StatusQueue, type StatusQueueEntry } from "./status-queue";

type NoticePresentation = ComponentProps<typeof Banner>;
export type StatusNoticeProps = NoticePresentation & {
  source?: string;
  noticeKey?: string;
  retainInHistory?: boolean;
};
const QueueContext = createContext<StatusQueue<NoticePresentation> | null>(null);

export function StatusCenterProvider({ children }: { children: ReactNode }) {
  const [queue] = useState(() => new StatusQueue<NoticePresentation>());
  return <QueueContext.Provider value={queue}>{children}</QueueContext.Provider>;
}

/** Drop-in for asynchronous notices. Occupies no space in the workspace. */
export function StatusNotice({
  source = "Workspace",
  noticeKey,
  retainInHistory = true,
  ...props
}: StatusNoticeProps) {
  const queue = useContext(QueueContext);
  const owner = useId();
  const { status, title, description, endContent, children, isDismissable, onDismiss } = props;
  const presentation = useMemo(
    () => ({ status, title, description, endContent, children, isDismissable, onDismiss }),
    [status, title, description, endContent, children, isDismissable, onDismiss],
  );
  useLayoutEffect(() => {
    if (!queue) return;
    const title = typeof presentation.title === "string" ? presentation.title : "Workspace notice";
    const detail = typeof presentation.description === "string" ? presentation.description : "";
    queue.publish(owner, {
      key: noticeKey ?? JSON.stringify([source, presentation.status, title, detail]),
      source,
      title,
      status: presentation.status,
      payload: presentation,
      retainInHistory,
    });
  }, [queue, owner, noticeKey, source, presentation, retainInHistory]);
  useLayoutEffect(() => () => queue?.release(owner), [queue, owner]);
  // Standalone surfaces and render-only consumers still get useful feedback.
  return queue ? null : <Banner {...props} />;
}

export function StatusCenterControl() {
  const queue = useContext(QueueContext);
  return queue ? <StatusControl queue={queue} /> : null;
}

function StatusControl({ queue }: { queue: StatusQueue<NoticePresentation> }) {
  const entries = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  const [open, setOpen] = useState(false);
  const visible = entries.filter((entry) => !entry.dismissed);
  const active = visible.filter((entry) => entry.active);
  const recent = visible.filter((entry) => !entry.active);
  const unread = visible.filter((entry) => entry.unread).length;
  const count = active.length || unread;
  const variant = active.some((entry) => entry.status === "error")
    ? "error"
    : active.some((entry) => entry.status === "warning")
      ? "warning"
      : active.length || unread
        ? "accent"
        : "neutral";
  const changeOpen = (value: boolean) => {
    setOpen(value);
    if (value) queue.markRead();
  };
  return (
    <>
      {/* Existing 48px title bar; reserve 128px for every count/severity state. */}
      <Button
        label="Status"
        aria-label={`Workspace status: ${active.length} active, ${unread} unread`}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-status-center-control
        variant="ghost"
        size="sm"
        width="calc(var(--spacing-12) * 2 + var(--spacing-8))"
        style={{ flexShrink: 0 }}
        icon={
          <StatusDot
            variant={variant}
            label={
              active.length
                ? `${active.length} active notices`
                : unread
                  ? "Unread notices"
                  : "No active notices"
            }
          />
        }
        endContent={<Badge label={count > 99 ? "99+" : String(count)} />}
        onClick={() => changeOpen(true)}
      />
      <Dialog
        isOpen={open}
        onOpenChange={changeOpen}
        width="min(calc(var(--spacing-12) * 10), calc(100vw - var(--spacing-8)))"
        maxHeight="75dvh"
        purpose="info"
      >
        <DialogHeader
          title="Workspace status"
          subtitle="Notices stay here while you work. Recent notices are kept for this app session."
          onOpenChange={changeOpen}
        />
        <VStack gap={0} isScrollable data-status-center-content>
          {!visible.length && (
            <Text color="secondary" style={{ padding: "var(--spacing-4)" }}>
              No notices.
            </Text>
          )}
          {!!active.length && <NoticeList title="Active" entries={active} queue={queue} />}
          {!!recent.length && <NoticeList title="Recent" entries={recent} queue={queue} />}
        </VStack>
        <HStack gap={2} padding={3} hAlign="end">
          <Button
            label="Mark all read"
            size="sm"
            variant="ghost"
            isDisabled={!unread}
            onClick={() => queue.markRead()}
          />
          <Button
            label="Clear recent"
            size="sm"
            variant="secondary"
            isDisabled={!recent.length}
            onClick={() => queue.clearRecent()}
          />
        </HStack>
      </Dialog>
    </>
  );
}

function NoticeList({
  title,
  entries,
  queue,
}: {
  title: string;
  entries: StatusQueueEntry<NoticePresentation>[];
  queue: StatusQueue<NoticePresentation>;
}) {
  return (
    <List density="balanced" hasDividers header={<Text weight="semibold">{title}</Text>}>
      {entries.map((entry) => (
        <ListItem
          key={entry.key}
          label={entry.title}
          startContent={
            <StatusDot
              variant={entry.status === "info" ? "accent" : entry.status}
              label={entry.status}
            />
          }
          description={
            <VStack gap={2} style={{ overflowWrap: "anywhere" }}>
              <Text type="supporting" color="secondary">
                {entry.source} · {entry.status} · {new Date(entry.updatedAt).toLocaleTimeString()}
              </Text>
              {entry.payload.description && (
                <Text style={{ whiteSpace: "pre-wrap" }}>{entry.payload.description}</Text>
              )}
              {entry.active && entry.payload.children}
              <HStack gap={2} wrap="wrap">
                {entry.active && entry.payload.endContent}
                {(!entry.active ||
                  entry.payload.isDismissable ||
                  entry.status === "success" ||
                  entry.status === "info") && (
                  <Button
                    label="Dismiss"
                    aria-label={`Dismiss ${entry.title}`}
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      queue.dismiss(entry.key);
                      if (entry.active) entry.payload.onDismiss?.();
                    }}
                  />
                )}
              </HStack>
            </VStack>
          }
        />
      ))}
    </List>
  );
}
