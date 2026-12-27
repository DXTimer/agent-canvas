import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { Button } from "@astryxdesign/core/Button";
import { Icon } from "@astryxdesign/core/Icon";
import { Text } from "@astryxdesign/core/Text";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { MaestroVoiceController, type VoiceState } from "./voice-controller";
import { Mic, Square } from "lucide-react";

const VoiceContext = createContext<MaestroVoiceController | null>(null);
const offSnapshot: VoiceState = { phase: "off", message: "Voice off" };
const inactiveSubscribe = () => () => {};
const inactiveSnapshot = () => offSnapshot;
export function MaestroVoiceShell({ children }: { children: ReactNode }) {
  const [controller] = useState(() => new MaestroVoiceController());
  useEffect(
    () => () => {
      void controller.stop();
    },
    [controller],
  );
  return (
    <VoiceContext value={controller}>
      <VStack height="100%" gap={0}>
        <VoiceIndicator controller={controller} />
        <StackItem size="fill">{children}</StackItem>
      </VStack>
    </VoiceContext>
  );
}
function VoiceIndicator({ controller }: { controller: MaestroVoiceController }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  if (state.phase === "off") return null;
  return (
    <HStack gap={2} padding={2} vAlign="center" role="region" aria-label="Maestro microphone">
      <StatusDot
        variant={state.phase === "error" ? "error" : "accent"}
        label={state.message}
        isPulsing={state.phase === "listening"}
      />
      <Text type="supporting">{state.error ?? state.message}</Text>
      <Button
        size="sm"
        label={state.phase === "error" ? "Dismiss voice error" : "End Voice"}
        onClick={() => controller.stop()}
      />
    </HStack>
  );
}
export function MaestroVoiceButton() {
  const controller = useContext(VoiceContext);
  const [error, setError] = useState("");
  const state = useSyncExternalStore(
    controller?.subscribe ?? inactiveSubscribe,
    controller?.getSnapshot ?? inactiveSnapshot,
  );
  if (!controller) return null;
  return (
    <HStack gap={2} vAlign="center">
      <Button
        size="sm"
        variant="ghost"
        icon={<Icon icon={!["off", "error"].includes(state.phase) ? Square : Mic} size="sm" />}
        label={!["off", "error"].includes(state.phase) ? "End Voice" : "Start Voice"}
        onClick={() => {
          setError("");
          if (!["off", "error"].includes(state.phase)) void controller.stop();
          else void controller.start().catch((error) => setError(String(error)));
        }}
      />
      {error.includes("another client") && (
        <Button
          size="sm"
          label="Take over voice"
          onClick={() => {
            setError("");
            void controller.start(true).catch((error) => setError(String(error)));
          }}
        />
      )}
    </HStack>
  );
}
