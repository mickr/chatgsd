/** Prefix used internally when rewriting `project:` hrefs so `@pierre/words` preserves them. */
export const AGENT_PROJECT_LINK_PREFIX = "/.chatgsd-project/";

const MARKDOWN_EXTENSION_RE = /\.(?:md|markdown)$/i;
const EXTERNAL_SCHEME_RE = /^(?:https?|mailto):/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;

/**
 * Strips trailing `#fragment`, `?query`, and optional `:line` / `:line:col`
 * suffixes from a path-like link target so extension checks see the filename.
 */
function stripLinkTargetSuffixes(target: string): string {
  const withoutHash = target.split("#", 1)[0];
  const withoutQuery = withoutHash.split("?", 1)[0];
  return withoutQuery.replace(/:\d+(?::\d+)?$/, "");
}

function hasNoExtension(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const lastSegment = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (!lastSegment || lastSegment === "." || lastSegment === "..") return false;
  // Ignore leading dot for dotfiles; any other dot marks an extension.
  const dotIndex = lastSegment.lastIndexOf(".");
  return dotIndex <= 0;
}

/** Whether `url` uses an external scheme safe to hand to the OS opener. */
export function isAllowedExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * Whether `rawHref` refers to a local markdown document or linked project file
 * that should open inside ChatGSD rather than in a web browser.
 */
export function isLocalDocumentLink(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) {
    return false;
  }

  if (/^project:/i.test(trimmed)) {
    return trimmed.slice("project:".length).trim().length > 0;
  }

  if (EXTERNAL_SCHEME_RE.test(trimmed)) {
    return false;
  }

  if (/^file:/i.test(trimmed)) {
    if (!/^file:\/\//i.test(trimmed)) return false;
    const pathPart = stripLinkTargetSuffixes(
      trimmed.replace(/^file:\/\/(?:localhost)?/i, ""),
    );
    return MARKDOWN_EXTENSION_RE.test(pathPart);
  }

  const isExplicitLocalPath =
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("~/") ||
    WINDOWS_DRIVE_RE.test(trimmed);

  if (isExplicitLocalPath) {
    const pathPart = stripLinkTargetSuffixes(trimmed);
    return MARKDOWN_EXTENSION_RE.test(pathPart) || hasNoExtension(pathPart);
  }

  // Reject any other URL scheme (e.g. javascript:, data:, tel:, custom:)
  // while still allowing bare relative markdown paths with :line suffixes
  // such as `notes.md:42`.
  const pathPart = stripLinkTargetSuffixes(trimmed);
  if (ANY_SCHEME_RE.test(pathPart)) {
    return false;
  }

  if (/^www\./i.test(pathPart)) {
    return false;
  }

  return MARKDOWN_EXTENSION_RE.test(pathPart);
}

/**
 * Normalizes a link entered or typed in the editor: preserves local markdown
 * paths, anchors, and explicit schemes, while prepending `https://` for bare
 * web domains like `example.com`.
 */
export function normalizeEditorLinkUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return trimmed;
  if (
    trimmed.startsWith("#") ||
    isLocalDocumentLink(trimmed) ||
    ANY_SCHEME_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

/**
 * Rewrites safe local markdown document URLs before `@pierre/words` runs its
 * built-in `defaultUrlTransform`, which otherwise strips `file:` and `project:`
 * schemes (and bare paths containing `:line` before any `/`).
 * Unsafe schemes like `javascript:` or non-markdown `file:` URLs are left
 * untouched so `@pierre/words` strips them as usual.
 */
export function transformAgentLinkUrl(
  url: string,
  key: "href" | "src",
): string | undefined {
  if (key !== "href") return url;
  const trimmed = url.trim();
  if (!trimmed) return trimmed;

  if (/^project:/i.test(trimmed) && isLocalDocumentLink(trimmed)) {
    return `${AGENT_PROJECT_LINK_PREFIX}${trimmed.slice("project:".length)}`;
  }

  if (/^file:\/\//i.test(trimmed) && isLocalDocumentLink(trimmed)) {
    const withoutScheme = trimmed.replace(/^file:\/\/(?:localhost)?/i, "");
    return withoutScheme.startsWith("/") ? withoutScheme : `/${withoutScheme}`;
  }

  if (WINDOWS_DRIVE_RE.test(trimmed) && isLocalDocumentLink(trimmed)) {
    return `/${trimmed.replace(/\\/g, "/")}`;
  }

  // A bare relative markdown path with a `:line` suffix (e.g. `plan.md:42`)
  // has a colon before any `/`, which `@pierre/words` would mistake for a
  // disallowed URL scheme unless prefixed with `./`.
  if (
    !trimmed.startsWith("/") &&
    !trimmed.startsWith("./") &&
    !trimmed.startsWith("../") &&
    !trimmed.startsWith("~/") &&
    !EXTERNAL_SCHEME_RE.test(trimmed) &&
    isLocalDocumentLink(trimmed) &&
    /^[^/?#]+:/.test(trimmed)
  ) {
    return `./${trimmed}`;
  }

  return trimmed;
}

/** Restores a `project:` href encoded by `transformAgentLinkUrl`. */
export function restoreAgentLinkHref(href: string): string {
  if (href.startsWith(AGENT_PROJECT_LINK_PREFIX)) {
    return `project:${href.slice(AGENT_PROJECT_LINK_PREFIX.length)}`;
  }
  return href;
}
