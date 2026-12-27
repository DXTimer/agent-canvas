import type { MaestroUtterance, MaestroVoiceLease } from "@agent-canvas/shared";
import { setVoiceFocus } from "../speech/voice-focus";
import type { MicVAD } from "@ricky0123/vad-web";
import { maestroClient } from "../data/client-maestro";
import { conversationClient } from "../data/client-conversation";
import { isDesktop, platform } from "../platform";
import { readSpeechPreferences } from "../speech/speech-preferences";
import { speechEngineFor, voiceForEngine } from "../speech/use-speech";
import type { SpeechPlayback } from "../speech/speech-engine";

function measure(name: string, options: PerformanceMeasureOptions) {
  if (performance.getEntriesByName(name, "measure").length >= 100) performance.clearMeasures(name);
  performance.measure(name, options);
}

export type VoiceState = {
  phase: "off" | "preparing" | "listening" | "recognizing" | "speaking" | "error";
  message: string;
  error?: string;
};
export class MaestroVoiceController {
  private state: VoiceState = { phase: "off", message: "Voice off" };
  private listeners = new Set<() => void>();
  private clientId = crypto.randomUUID();
  private lease?: MaestroVoiceLease;
  private worker?: Worker;
  private vad?: MicVAD;
  private stream?: MediaStream;
  private playback?: SpeechPlayback;
  private utterance?: MaestroUtterance;
  private generation = 0;
  private transcriptionLeases = new Map<string, string>();
  private recognitionStarts = new Map<string, number>();
  private timers: ReturnType<typeof setInterval>[] = [];
  private seen = new Set<string>();
  private interrupting: Promise<void> = Promise.resolve();
  private polling = false;
  private cancelPreparation?: () => void;
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(state: VoiceState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  private fail = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const stopping = this.stop();
    const generation = this.generation;
    void stopping.then(() => {
      if (generation === this.generation)
        this.update({ phase: "error", message: "Voice stopped", error: message });
    });
  };
  async start(takeover = false) {
    if (!["off", "error"].includes(this.state.phase)) return;
    if (!navigator.mediaDevices?.getUserMedia)
      throw new Error("Microphone capture requires a supported browser and secure origin.");
    const generation = ++this.generation;
    this.update({ phase: "preparing", message: "Preparing local recognition" });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (generation !== this.generation) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      this.stream = stream;
      for (const track of stream.getAudioTracks())
        track.addEventListener(
          "ended",
          () => {
            if (generation === this.generation)
              this.fail(new Error("The microphone disconnected or its permission was removed."));
          },
          { once: true },
        );
      const snapshot = await maestroClient.snapshot();
      if (generation !== this.generation) return;
      if (!snapshot.conversation) throw new Error("Set up Maestro before starting voice.");
      const lease = await maestroClient.voice(
        snapshot.conversation.sessionId,
        this.clientId,
        takeover,
      );
      if (generation !== this.generation) {
        await maestroClient.endVoice(lease).catch(() => {});
        return;
      }
      this.lease = lease;
      setVoiceFocus(true);
      this.timers.push(
        setInterval(() => {
          const lease = this.lease;
          if (lease)
            void maestroClient
              .heartbeat(lease)
              .then((updated) => {
                if (this.lease?.id === updated.id) this.lease = updated;
              })
              .catch(async (error) => {
                if (generation !== this.generation || this.lease?.id !== lease.id) return;
                const state = await maestroClient.voiceState().catch(() => undefined);
                if (generation !== this.generation || this.lease?.id !== lease.id) return;
                if (state?.lease?.clientId === this.clientId && state.lease.id !== lease.id) {
                  this.utterance = undefined;
                  this.playback?.cancel();
                  this.playback = undefined;
                  this.lease = state.lease;
                } else this.fail(error);
              });
        }, 5000),
      );
      if (isDesktop()) {
        const off = await platform.speech.onWhisperDownload((progress) => {
          if (generation === this.generation)
            this.update({
              phase: "preparing",
              message: `Downloading verified recognition model (${Math.round((progress.loaded / progress.total) * 100)}%)`,
            });
        });
        try {
          await platform.speech.prepareWhisper();
        } finally {
          off();
        }
      }
      if (generation !== this.generation) return;
      this.worker = new Worker(new URL("../speech/whisper.worker.ts", import.meta.url), {
        type: "module",
      });
      await new Promise<void>((resolve, reject) => {
        this.cancelPreparation = () => reject(new Error("Voice preparation cancelled."));
        this.worker!.onerror = (event) => reject(new Error(event.message));
        this.worker!.onmessage = (event) => {
          if (event.data.type === "ready") resolve();
          else if (event.data.type === "error") reject(new Error(event.data.message));
          else
            this.update({
              phase: "preparing",
              message: `${event.data.message} (${Math.round(event.data.progress * 100)}%)`,
            });
        };
        this.worker!.postMessage({
          type: "prepare",
          desktop: isDesktop(),
          origin: window.location.origin,
        });
      });
      this.cancelPreparation = undefined;
      if (generation !== this.generation) return;
      this.worker.onmessage = (event) => {
        if (event.data.generation !== this.generation) return;
        if (event.data.type === "error") this.fail(event.data.message);
        else if (event.data.type === "transcript") {
          measure("maestro.recognition.processing", {
            start: performance.now() - event.data.recognitionMs,
            end: performance.now(),
            detail: { utteranceId: event.data.id },
          });
          void this.submit(event.data.id, event.data.text, generation).catch(this.fail);
        }
      };
      this.worker.onerror = (event) => {
        if (generation === this.generation) this.fail(event.message);
      };
      const { MicVAD } = await import("@ricky0123/vad-web");
      if (generation !== this.generation) return;
      const vad = await MicVAD.new({
        model: "v5",
        startOnLoad: false,
        baseAssetPath: new URL("/voice-runtime/", location.href).href,
        onnxWASMBasePath: new URL("/voice-runtime/", location.href).href,
        getStream: async () => this.stream!,
        pauseStream: async () => {},
        resumeStream: async () => this.stream!,
        onSpeechRealStart: () => {
          if (generation === this.generation)
            this.interrupting = this.interrupting.then(() => this.bargeIn()).catch(this.fail);
        },
        onSpeechEnd: (audio) => {
          if (generation !== this.generation) {
            audio.fill(0);
            return;
          }
          if (this.transcriptionLeases.size >= 4) {
            audio.fill(0);
            this.fail(
              new Error(
                "Local recognition could not keep up. Voice stopped before accepting another utterance; continue through text or restart voice.",
              ),
            );
            return;
          }
          this.update({ phase: "recognizing", message: "Recognizing locally" });
          const id = crypto.randomUUID();
          this.transcriptionLeases.set(id, this.lease!.id);
          this.recognitionStarts.set(id, performance.now());
          this.worker?.postMessage({ type: "transcribe", id, generation: this.generation, audio }, [
            audio.buffer,
          ]);
        },
        onVADMisfire: () => this.update({ phase: "listening", message: "Listening" }),
      });
      if (generation !== this.generation) {
        await vad.destroy();
        return;
      }
      this.vad = vad;
      await vad.start();
      if (generation !== this.generation) return;
      this.update({ phase: "listening", message: "Listening" });
      this.timers.push(
        setInterval(() => {
          if (this.vad?.errored) this.fail(new Error(this.vad.errored));
          else void this.poll().catch(this.fail);
        }, 300),
      );
      setVoiceFocus(true);
    } catch (error) {
      if (generation !== this.generation) return;
      this.fail(error);
      throw error;
    }
  }
  private async submit(id: string, text: string, generation: number) {
    const leaseId = this.transcriptionLeases.get(id);
    this.transcriptionLeases.delete(id);
    const recognizedAt = performance.now();
    const recognitionStart = this.recognitionStarts.get(id);
    this.recognitionStarts.delete(id);
    if (recognitionStart !== undefined)
      measure("maestro.recognition.total", {
        start: recognitionStart,
        end: recognizedAt,
        detail: { utteranceId: id },
      });
    await this.interrupting;
    if (leaseId !== this.lease?.id) return;
    if (generation !== this.generation || !this.lease) return;
    if (text) {
      const dispatchStart = performance.now();
      await maestroClient.transcript(this.lease, id, text);
      measure("maestro.dispatch", {
        start: dispatchStart,
        end: performance.now(),
        detail: { utteranceId: id },
      });
    }
    if (generation === this.generation) this.update({ phase: "listening", message: "Listening" });
  }
  private async bargeIn() {
    const startedAt = performance.now();
    const generation = this.generation;
    const lease = this.lease;
    if (!lease) return;
    const utterance = this.utterance;
    this.utterance = undefined;
    this.playback?.cancel();
    this.playback = undefined;
    if (utterance)
      await maestroClient.acknowledge(lease, utterance.id, "interrupted").catch(() => {});
    const state = await conversationClient.state(lease.sessionId);
    if (state.activeTurnId) {
      await conversationClient.interrupt(lease.sessionId, state.activeTurnId).catch((error) => {
        if (error.status !== 409) throw error;
      });
      const deadline = Date.now() + 30_000;
      while (generation === this.generation) {
        const current = await conversationClient.state(lease.sessionId);
        if (!current.activeTurnId && !current.recovery) break;
        if (Date.now() >= deadline)
          throw new Error(
            "Native interruption has not reconciled. Your next voice message was not sent.",
          );
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    measure("maestro.interruption", {
      start: startedAt,
      end: performance.now(),
      detail: { sessionId: lease.sessionId },
    });
  }
  private async poll() {
    if (this.polling || !this.lease) return;
    this.polling = true;
    const generation = this.generation;
    try {
      const state = await maestroClient.voiceState();
      if (generation !== this.generation || !this.lease) return;
      if (!state.lease || state.lease.clientId !== this.clientId) {
        await this.stop();
        return;
      }
      if (state.lease.id !== this.lease.id) {
        this.utterance = undefined;
        this.playback?.cancel();
        this.playback = undefined;
        this.lease = state.lease;
      }
      if (this.utterance) {
        if (state.utterances.find((u) => u.id === this.utterance!.id)?.state === "interrupted") {
          this.utterance = undefined;
          this.playback?.cancel();
          this.playback = undefined;
        } else return;
      }
      const item = state.utterances.find(
        (u) => u.leaseId === this.lease!.id && u.state === "pending" && !this.seen.has(u.id),
      );
      if (!item) {
        if (
          this.utterance &&
          state.utterances.find((u) => u.id === this.utterance!.id)?.state === "interrupted"
        ) {
          this.playback?.cancel();
          this.playback = undefined;
          this.utterance = undefined;
        }
        return;
      }
      this.seen.add(item.id);
      this.utterance = item;
      if (this.seen.size > 200) this.seen.delete(this.seen.values().next().value!);
      const lease = this.lease;
      const preferences = readSpeechPreferences();
      let engineId = preferences.engine;
      let voiceUri = voiceForEngine(preferences);
      if (engineId === "system" && !isDesktop()) {
        const synth = window.speechSynthesis;
        if (synth && !synth.getVoices().length) {
          await new Promise<void>((resolve) => {
            const ready = () => {
              clearTimeout(timer);
              synth.removeEventListener("voiceschanged", ready);
              resolve();
            };
            const timer = setTimeout(ready, 1000);
            synth.addEventListener("voiceschanged", ready);
          });
        }
        if (
          generation !== this.generation ||
          this.lease?.id !== lease.id ||
          this.utterance?.id !== item.id
        )
          return;
        const local = synth?.getVoices().filter((v) => v.localService) ?? [];
        const selected = local.find((v) => v.voiceURI === voiceUri) ?? local[0];
        if (selected) voiceUri = selected.voiceURI;
        else {
          engineId = "kokoro";
          voiceUri = preferences.kokoroVoice;
        }
      }
      const engine = speechEngineFor(engineId);
      let playbackStartedAt: number | undefined;
      let acknowledgements = Promise.resolve();
      const acknowledge = (state: "started" | "completed" | "error", error?: string) => {
        if (
          generation !== this.generation ||
          this.lease?.id !== lease.id ||
          this.utterance?.id !== item.id
        )
          return;
        if (state !== "started") {
          if (playbackStartedAt !== undefined)
            measure("maestro.playback", {
              start: playbackStartedAt,
              end: performance.now(),
              detail: { utteranceId: item.id, state },
            });
          this.playback = undefined;
        }
        acknowledgements = acknowledgements
          .then(async () => {
            if (
              generation !== this.generation ||
              this.lease?.id !== lease.id ||
              this.utterance?.id !== item.id
            )
              return;
            await maestroClient.acknowledge(lease, item.id, state, error);
            if (
              state !== "started" &&
              generation === this.generation &&
              this.lease?.id === lease.id &&
              this.utterance?.id === item.id
            ) {
              this.utterance = undefined;
              this.update({ phase: "listening", message: "Listening" });
            }
          })
          .catch((error) => {
            if (
              generation === this.generation &&
              this.lease?.id === lease.id &&
              this.utterance?.id === item.id
            )
              this.fail(error);
          });
      };
      const playbackRequestedAt = performance.now();
      this.playback = engine.speak(
        [item.text],
        { voiceUri, rate: preferences.rate, volume: preferences.volume, localOnly: true },
        {
          onStart: () => {
            if (
              generation !== this.generation ||
              this.lease?.id !== lease.id ||
              this.utterance?.id !== item.id
            )
              return;
            playbackStartedAt = performance.now();
            measure("maestro.playback.start", {
              start: playbackRequestedAt,
              end: playbackStartedAt,
              detail: { utteranceId: item.id, engine: engineId },
            });
            this.update({ phase: "speaking", message: "Speaking · microphone on" });
            acknowledge("started");
          },
          onEnd: () => acknowledge("completed"),
          onError: (error) => acknowledge("error", error),
        },
      );
    } finally {
      this.polling = false;
    }
  }
  async stop() {
    this.generation++;
    this.cancelPreparation?.();
    this.cancelPreparation = undefined;
    this.utterance = undefined;
    this.playback?.cancel();
    this.playback = undefined;
    this.worker?.terminate();
    this.worker = undefined;
    const vad = this.vad;
    this.vad = undefined;
    if (vad) await vad.destroy();
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = undefined;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    const lease = this.lease;
    this.lease = undefined;
    if (lease) {
      try {
        await maestroClient.endVoice(lease);
      } catch {
        // Fresh Chat may have transferred ownership before our next poll. End
        // the same client's successor lease, never another client's takeover.
        const current = await maestroClient.voiceState().catch(() => undefined);
        if (current?.lease?.clientId === this.clientId)
          await maestroClient.endVoice(current.lease).catch(() => {});
      }
    }
    this.transcriptionLeases.clear();
    this.recognitionStarts.clear();
    this.seen.clear();
    this.interrupting = Promise.resolve();
    this.update({ phase: "off", message: "Voice off" });
    setVoiceFocus(false);
  }
}
