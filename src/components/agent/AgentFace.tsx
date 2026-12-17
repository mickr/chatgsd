import { useId } from "react";
import faceShell from "../../assets/agent-face.png";

/** Use the original ChatGSD silhouette. The eyes follow the writing pointer. */
export function AgentFace({ looking = false, size = 30 }: { looking?: boolean; size?: number }) {
  const id = useId();
  return <svg className="agent-face" width={size} height={size} viewBox="0 0 40 40" aria-hidden="true" fill="currentColor">
    <defs>
      <mask id={id} style={{ maskType: "alpha" }}>
        <image href={faceShell} width="40" height="40" />
      </mask>
    </defs>
    <path d="M0 0H40V40H0Z" mask={`url(#${id})`} />
    <g data-looking={looking || undefined}>
      <rect x="12" y="22" width="3.5" height="6" rx="1.75" />
      <rect x="24" y="22" width="3.5" height="6" rx="1.75" />
    </g>
  </svg>;
}
