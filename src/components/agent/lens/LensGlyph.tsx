import type { ReactNode } from "react";
import type { GuideKey } from "../../../lib/agent/lens/guide";

// 16px line glyphs on a 16 grid, drawn in the label's tint by the tile around them.
const PATHS: Record<GuideKey, ReactNode> = {
  main: <path d="M8 2.2l1.75 3.6 3.95.55-2.86 2.8.68 3.94L8 11.23l-3.52 1.86.68-3.94-2.86-2.8 3.95-.55z" />,
  cornerstone: (
    <>
      <path d="M2.5 13.5h11" />
      <path d="M3.5 13.5V7.5h9v6" />
      <path d="M2.5 7.5L8 3l5.5 4.5" />
      <path d="M6.5 13.5v-3h3v3" />
    </>
  ),
  key_fact: (
    <>
      <circle cx="5.5" cy="8" r="2.75" />
      <path d="M8.25 8h5.25M11.5 8v2M13.5 8v1.5" />
    </>
  ),
  risk: (
    <>
      <path d="M8 2.5l6 10.5H2z" />
      <path d="M8 6.75v2.75M8 11.25v.01" />
    </>
  ),
  recommendation: (
    <>
      <path d="M2.75 8h9.5" />
      <path d="M9 4.75L12.25 8 9 11.25" />
    </>
  ),
  commitment: (
    <>
      <rect x="2.75" y="2.75" width="10.5" height="10.5" rx="2.5" />
      <path d="M5.5 8.25l1.75 1.75 3.25-3.75" />
    </>
  ),
  question: (
    <>
      <path d="M5.75 6.1a2.3 2.3 0 114.1 1.4c-.7.75-1.85 1.15-1.85 2.35" />
      <path d="M8 12.25v.01" />
    </>
  ),
  assumption: (
    <>
      <path d="M3 10.5c1.5-4.5 8.5-4.5 10 0" />
      <path d="M4.75 13h6.5" />
      <path d="M8 3v1.5" />
    </>
  ),
  hedge: <path d="M2.5 9c1.4-2.4 2.9-2.4 4.1-.6 1.2 1.8 2.7 1.8 4.1-.6l.8-1.3" />,
  padding: (
    <>
      <circle cx="4.5" cy="4.75" r="1.75" />
      <circle cx="4.5" cy="11.25" r="1.75" />
      <path d="M6 5.75l7.5 5.25M6 10.25L13.5 5" />
    </>
  ),
  claim: <path d="M3 3.5h10v6.5H8.25L5 12.75V10H3z" />,
  support: (
    <>
      <path d="M4 2.75h5.5l2.5 2.5v8H4z" />
      <path d="M6.25 8.5h3.5M6.25 10.75h3.5" />
    </>
  ),
  reported: (
    <>
      <path d="M3.5 5.5c0-1.4.9-2.25 2.25-2.5M3.5 5.5v3h2.75v-3H3.5z" />
      <path d="M9.25 5.5c0-1.4.9-2.25 2.25-2.5M9.25 5.5v3H12v-3H9.25z" />
    </>
  ),
  concluded: (
    <>
      <circle cx="8" cy="8" r="5.25" />
      <circle cx="8" cy="8" r="1.75" />
    </>
  ),
  picked: <path d="M4.5 2.75h7v10.5L8 10.75l-3.5 2.5z" />,
  missing: (
    <>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M5.75 5.75l4.5 4.5M10.25 5.75l-4.5 4.5" />
    </>
  ),
  unknown: (
    <>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M8 5v3.25l2 1.25" />
    </>
  ),
  found: (
    <>
      <circle cx="8" cy="8" r="5.25" />
      <path d="M5.75 8.25l1.5 1.5 3-3.25" />
    </>
  ),
};

/** A label's glyph, drawn in `currentColor`. */
export function LensGlyph({ kind, className }: { kind: GuideKey; className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {PATHS[kind]}
    </svg>
  );
}
