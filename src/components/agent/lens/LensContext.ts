import { createContext } from "react";
import type { TranscriptItem } from "../../../context/AgentContext";

/**
 * What a reply needs to draw the reading lens. The panel provides it only while
 * the lens is on, so with the lens off a reply renders as plain markdown and
 * does no lens work at all. `items` is a getter so a growing transcript doesn't
 * re-render every finished reply.
 */
export interface LensSettings {
  labelsAllowed: boolean;
  engineRoomReady: boolean;
  enableLabels: () => void;
  /** The conversation's transcript as it is now. */
  items: () => readonly TranscriptItem[];
  /** Sends a message as the writer; null while the agent can't take one. */
  send: ((message: string) => void) | null;
}

export const LensContext = createContext<LensSettings | null>(null);
