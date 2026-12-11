import type { MouseEvent } from "react";
import "./ControlButton.css";

export type Glyph = "play" | "pause" | "previous" | "next";

const PATHS: Record<Glyph, string> = {
  play: "M8 5.5v13l11-6.5z",
  pause: "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z",
  previous: "M6 6h2v12H6zM9.5 12 18 18V6z",
  next: "M16 6h2v12h-2zM6 18l8.5-6L6 6z",
};

// A focused button would be pressed by Space as well as the panel key, toggling twice.
const keepFocus = (e: MouseEvent) => e.preventDefault();

// One playback control: faint until the header is hovered (see ControlButton.css).
export function ControlButton({
  glyph,
  label,
  onPress,
  className = "",
}: {
  glyph: Glyph;
  label: string;
  onPress: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`control ${className}`}
      aria-label={label}
      onMouseDown={keepFocus}
      onClick={onPress}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d={PATHS[glyph]} />
      </svg>
    </button>
  );
}
