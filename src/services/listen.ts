import { Channel, invoke } from "@tauri-apps/api/core";

export interface SpeechVoice {
  id: string;
  name: string;
  language: string;
  /** 1 default, 2 enhanced, 3 premium. */
  quality: number;
  /** The voice macOS uses for its current language. */
  isDefault: boolean;
}

export type SpeechEvent =
  | { kind: "chunk"; index: number; path: string; duration: number; words: number[] }
  | { kind: "failed"; message: string }
  | { kind: "done" };

export function speechVoices(): Promise<SpeechVoice[]> {
  return invoke("speech_voices");
}

/** Renders each text to audio in order and resolves to the render's generation. Starting another render cancels this one. */
export function renderSpeech(texts: string[], voice: string | null, onEvent: (event: SpeechEvent) => void): Promise<number> {
  const channel = new Channel<SpeechEvent>();
  channel.onmessage = onEvent;
  return invoke("speech_render", { texts, voice, onEvent: channel });
}

/** Cancels render `generation` unless a newer render has replaced it. */
export function stopSpeech(generation: number): Promise<void> {
  return invoke("speech_stop", { generation });
}
