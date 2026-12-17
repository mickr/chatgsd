import type { LightThemeId, DarkThemeId } from "../lib/themes";
import type { LensLabeller, PermissionMode } from "../services/agent";

export interface NoteMetadata {
  id: string;
  title: string;
  preview: string;
  modified: number;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  path: string;
  modified: number;
}

export interface ThemeSettings {
  mode: "light" | "dark" | "system";
  lightTheme?: LightThemeId;
  darkTheme?: DarkThemeId;
}

export type FontFamily = "system-sans" | "serif" | "monospace";
export type TextDirection = "auto" | "ltr" | "rtl";
export type EditorWidth = "narrow" | "normal" | "wide" | "full" | "custom";

export interface EditorFontSettings {
  baseFontFamily?: FontFamily;
  baseFontSize?: number; // in px, default 16
  boldWeight?: number; // 600, 700, 800 for headings and bold text
  lineHeight?: number; // default 1.6
}

// Customizable theme color keys (maps to CSS --color-* variables)
export type ThemeColorKey =
  | "bg"
  | "bg-secondary"
  | "bg-muted"
  | "bg-emphasis"
  | "text"
  | "text-muted"
  | "border"
  | "accent"
  | "selection";

// Partial map of color overrides (hex strings)
export type CustomColors = Partial<Record<ThemeColorKey, string>>;

// Per-folder settings (stored in .scratch/settings.json)
export interface Settings {
  theme: ThemeSettings;
  editorFont?: EditorFontSettings;
  gitEnabled?: boolean;
  foldersEnabled?: boolean;
  pinnedNoteIds?: string[];
  textDirection?: TextDirection;
  editorWidth?: EditorWidth;
  customEditorWidthPx?: number;
  sidebarWidthPx?: number;
  defaultNoteName?: string;
  interfaceZoom?: number;
  agentModel?: string;
  agentReasoningEffort?: string;
  agentPriorityMode?: boolean;
  /** Opt in to Gemini 4 Hydrogen Low for short wording questions. */
  agentQuickReplies?: boolean;
  agentPanelWidthPx?: number;
  agentComputerAccess?: boolean;
  agentWebAccess?: boolean;
  agentReadingLens?: boolean;
  agentLensLabels?: boolean;
  /** Unset means "assisted": uses the local model on split votes once installed. */
  agentLensLabeller?: LensLabeller;
  agentResearchModel?: string;
  agentResearchBrief?: string;
  agentAntigravityEnabled?: boolean;
  /** Unset means on: ChatGPT and Antigravity planners hand open-note edits to an Engine Room model. */
  agentFastEditorHandoff?: boolean;
  agentFastEditorModel?: string;
  /** Optional model override for follow-along check-ins, writing help, and starters (unset follows chat model). */
  agentCompanionModel?: string;
  /** Global permission mode for local harnesses (Codex and Antigravity). */
  agentPermissionMode?: PermissionMode;
  ignoredPatterns?: string[];
  customColorsLight?: CustomColors;
  customColorsDark?: CustomColors;
}

export interface FolderNode {
  name: string;
  path: string;
  children: FolderNode[];
  notes: NoteMetadata[];
}
