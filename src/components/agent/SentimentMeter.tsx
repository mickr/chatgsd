import type { CSSProperties } from "react";
import { useAgent } from "../../context/AgentContext";
import type { AgentExpression } from "../../services/agent";
import {
  agentMood,
  agentPresence,
  type InlineActivityState,
} from "./InlineAgentActivity";
import "./SentimentMeter.css";

const WORDS: Record<AgentExpression["expression"], string> = {
  neutral: "Neutral",
  curious: "Curious",
  focused: "Focused",
  uncertain: "Unsure",
  pleased: "Pleased",
  concerned: "Concerned",
};
const WORKING = new Set<InlineActivityState>([
  "thinking",
  "reading",
  "researching",
  "editing",
]);
const clamp = (value: number, low: number, high: number) =>
  Math.max(low, Math.min(high, value));

/**
 * The sentiment's color: grey at neutral, warming through amber to red as it
 * falls, and greening as it rises, more saturated the further it leans.
 */
export function moodColor(sentiment: number) {
  const lean = Math.abs(sentiment);
  const hue = sentiment >= 0 ? 145 : 42 - 42 * clamp((lean - 0.2) / 0.8, 0, 1);
  return `hsl(${Math.round(hue)} ${Math.round(clamp(lean * 1.6, 0, 1) * 72)}% 58%)`;
}

/** How the agent feels about the writing, from concerned to pleased, at the strength it reports. */
export function SentimentMeterView({
  mood,
  working = false,
}: {
  mood: AgentExpression;
  working?: boolean;
}) {
  const sentiment = clamp(mood.sentiment, -1, 1);
  const intensity = clamp(mood.intensity, 0, 1);
  const word = WORDS[mood.expression];
  const style = {
    "--mood": moodColor(sentiment),
    "--mood-at": `${(sentiment + 1) * 50}%`,
    "--mood-from": `${50 + Math.min(0, sentiment) * 50}%`,
    "--mood-span": `${Math.abs(sentiment) * 50}%`,
    "--mood-glow": `${3 + intensity * 9}px`,
    "--mood-strength": 0.45 + intensity * 0.55,
  } as CSSProperties;
  return (
    <div
      className="sentiment-meter"
      role="meter"
      aria-label="Agent sentiment"
      aria-valuemin={-1}
      aria-valuemax={1}
      aria-valuenow={Number(sentiment.toFixed(2))}
      aria-valuetext={word}
      title={`Agent sentiment: ${word.toLowerCase()}`}
      data-strong={Math.abs(sentiment) >= 0.5 || undefined}
      data-working={working || undefined}
      style={style}
    >
      <span className="sentiment-meter-track" aria-hidden="true">
        <span className="sentiment-meter-fill" />
        <span className="sentiment-meter-dot" />
      </span>
      <span className="sentiment-meter-word">{word}</span>
    </div>
  );
}

/** The agent's current sentiment, while it has one to report. */
export function SentimentMeter() {
  const agent = useAgent();
  const presence = agentPresence(agent);
  const active =
    agent.coediting ||
    agent.conversation.runId !== null ||
    presence.state === "error";
  if (!active && !presence.expression) return null;
  return (
    <SentimentMeterView
      mood={agentMood(presence.state, presence.expression)}
      working={WORKING.has(presence.state)}
    />
  );
}
