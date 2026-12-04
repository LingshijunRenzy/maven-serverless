import type { IconNode, SVGProps } from "lucide";

function IconShape({ tag, attrs }: { readonly tag: string; readonly attrs: SVGProps }) {
  switch (tag) {
    case "circle":
      return <circle {...attrs} />;
    case "line":
      return <line {...attrs} />;
    case "path":
      return <path {...attrs} />;
    case "polygon":
      return <polygon {...attrs} />;
    case "polyline":
      return <polyline {...attrs} />;
    case "rect":
      return <rect {...attrs} />;
    default:
      return null;
  }
}

export function LucideIcon({
  icon,
  className = "",
}: {
  readonly icon: IconNode;
  readonly className?: string;
}) {
  return (
    <svg
      class={`lucide-icon ${className}`.trim()}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {icon.map(([tag, attrs]) => (
        <IconShape tag={tag} attrs={attrs} />
      ))}
    </svg>
  );
}
