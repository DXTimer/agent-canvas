import {
  FastForward,
  Pause,
  Play,
  Rewind,
  RotateCcw,
  Square,
  ThumbsDown,
  ThumbsUp,
} from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { formatPlaybackTime } from "../speech/chunk-timing";
import type { SpeechEngineStatus } from "../speech/speech-engine";
import {
  SKIP_SECONDS,
  usePlaybackProgress,
  useSpeech,
  type PreparingReason,
} from "../speech/use-speech";

/**
 * The controls for whatever reply is being read aloud, wherever it was started.
 *
 * Shared by both session surfaces on purpose. The rich view hangs one off the
 * bubble being read; the terminal, which has no message structure to hang
 * anything off, puts the same control in the session toolbar. One player per
 * session means the two are the same playback, so the transport has to be the
 * same component rather than two that drift.
 */

/**
 * What the speak control says while it is getting ready.
 *
 * Three different waits hide behind one spinner, and they are nothing alike. A
 * neural engine fetching its model is a progress bar's worth of download. That
 * same engine synthesising the first sentence is a second or two. The daemon
 * rewriting the reply into spoken language is a model turn — twenty seconds is
 * normal and a minute is possible.
 *
 * A spinner that will not say which of those it is doing reports a working
 * feature as a hang, which is exactly how this surfaced the first time. So the
 * wait always names its own cause.
 */
export function preparingLabel(status: SpeechEngineStatus, reason: PreparingReason): string {
  if (reason === "rewriting") return "Rewriting this reply for listening…";
  if (status.state === "loading") return status.message;
  return "Preparing the voice…";
}

/**
 * The transport for the reply currently being read.
 *
 * `⟲ · −15s · ▶/⏸ · +15s · 0:42 / 3:18`, plus thumbs when what is being spoken
 * is an AI rendition rather than the reply itself — a rating only means
 * something when there is a rewriting to judge.
 *
 * The clock is polled here rather than held in the speech context, so a value
 * that changes four times a second repaints this row and nothing else.
 */
export function MessageTransport({ speechKey }: { speechKey: string }) {
  const speech = useSpeech();
  const isActive = speech.speakingKey === speechKey;
  const { elapsed, total } = usePlaybackProgress(speech, isActive);

  // A system voice cannot begin an utterance part-way through, so its skip
  // lands on the nearest sentence. Saying so beats a control that quietly
  // misses by a few seconds.
  const skipSuffix = speech.seeksExactly ? "" : " (to the nearest sentence)";

  return (
    <HStack gap={1} vAlign="center">
      <Button
        label="Start this reply again"
        tooltip="Start again"
        variant="ghost"
        size="sm"
        isIconOnly
        icon={<Icon icon={RotateCcw} size="sm" />}
        onClick={() => speech.restart()}
      />
      <Button
        label={`Back ${SKIP_SECONDS} seconds${skipSuffix}`}
        tooltip={`Back ${SKIP_SECONDS}s`}
        variant="ghost"
        size="sm"
        isIconOnly
        icon={<Icon icon={Rewind} size="sm" />}
        onClick={() => speech.skip(-SKIP_SECONDS)}
      />
      <Button
        label={speech.isPaused ? "Continue reading" : "Pause reading"}
        tooltip={speech.isPaused ? "Continue" : "Pause"}
        variant="ghost"
        size="sm"
        isIconOnly
        icon={<Icon icon={speech.isPaused ? Play : Pause} size="sm" />}
        onClick={() => (speech.isPaused ? speech.resume() : speech.pause())}
      />
      <Button
        label={`Forward ${SKIP_SECONDS} seconds${skipSuffix}`}
        tooltip={`Forward ${SKIP_SECONDS}s`}
        variant="ghost"
        size="sm"
        isIconOnly
        icon={<Icon icon={FastForward} size="sm" />}
        onClick={() => speech.skip(SKIP_SECONDS)}
      />
      <Button
        label="Stop reading this reply"
        tooltip="Stop"
        variant="ghost"
        size="sm"
        isIconOnly
        icon={<Icon icon={Square} size="sm" />}
        onClick={() => speech.stop()}
      />
      <Text type="supporting" color="secondary">
        {`${formatPlaybackTime(elapsed)} / ${formatPlaybackTime(total)}`}
      </Text>
      {speech.renditionId ? <RenditionRating /> : null}
    </HStack>
  );
}

/**
 * Thumbs on a spoken rendition.
 *
 * Only appears when a rendition was actually used, so a thumb is never
 * ambiguous about what it is judging. This is the whole feedback mechanism for
 * now: the rows accumulate, and improving the rewriting is a separate exercise
 * once there are enough of them to learn from.
 */
function RenditionRating() {
  const speech = useSpeech();
  return (
    <>
      <Button
        label="This reading was good"
        tooltip="Good reading"
        variant={speech.rating === "good" ? "secondary" : "ghost"}
        size="sm"
        isIconOnly
        icon={<Icon icon={ThumbsUp} size="sm" />}
        onClick={() => speech.rate("good")}
      />
      <Button
        label="This reading was poor"
        tooltip="Poor reading"
        variant={speech.rating === "bad" ? "secondary" : "ghost"}
        size="sm"
        isIconOnly
        icon={<Icon icon={ThumbsDown} size="sm" />}
        onClick={() => speech.rate("bad")}
      />
    </>
  );
}
