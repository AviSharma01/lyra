import { useEffect, useState, type MouseEvent } from "react";
import { lyraCommands } from "../lyraCommands";
import { useLyraState } from "../useLyraState";
import { ControlButton } from "./ControlButton";
import { TranslatingPill } from "./TranslatingPill";
import { formatTime, positionAt } from "./trackTime";
import "./TrackHeader.css";

// Full or compact by its container's size (TrackHeader.css); one markup for both.
export function TrackHeader() {
  const { track, tick, lyrics } = useLyraState();
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(id);
  }, []);

  if (track === null) return null;
  const position = tick ? Math.min(positionAt(tick, now), track.durationMs) : 0;
  const progress = track.durationMs > 0 ? position / track.durationMs : 0;
  const playing = tick?.playing ?? false;
  const playPause = (className?: string) => (
    <ControlButton
      glyph={playing ? "pause" : "play"}
      label={playing ? "Pause" : "Play"}
      onPress={lyraCommands.playPause}
      className={className}
    />
  );
  const previous = (
    <ControlButton glyph="previous" label="Previous" onPress={lyraCommands.previous} />
  );
  const next = <ControlButton glyph="next" label="Next" onPress={lyraCommands.next} />;
  const seekAt = (e: MouseEvent<HTMLDivElement>) => {
    const bar = e.currentTarget.getBoundingClientRect();
    if (bar.width > 0) lyraCommands.seek(((e.clientX - bar.left) / bar.width) * track.durationMs);
  };

  return (
    <div className="track-header" data-tauri-drag-region>
      <div className="track-row" data-tauri-drag-region>
        {/* Full: just the art. Compact: play/pause over it, even with no art to cover. */}
        <div className="track-art-slot">
          {track.artwork && <img className="track-art" src={track.artwork} alt="" />}
          {playPause("control--over-art")}
        </div>
        <div className="track-text" data-tauri-drag-region>
          <p className="track-title">{track.title}</p>
          <p className="track-artist">{track.artist}</p>
        </div>
        {lyrics.status === "ready" && !lyrics.synced && (
          <span className="unsynced-badge">Unsynced</span>
        )}
        <TranslatingPill />
        <div className="skip-compact">
          {previous}
          {next}
        </div>
      </div>
      <div className="seek-bar" onMouseDown={(e) => e.preventDefault()} onClick={seekAt}>
        <div className="progress-bar">
          <div className="progress-fill" style={{ width: `${progress * 100}%` }} />
        </div>
      </div>
      <div className="track-times" data-tauri-drag-region>
        <span>{formatTime(position)}</span>
        <div className="controls-full">
          {previous}
          {playPause()}
          {next}
        </div>
        <span className="track-total">{formatTime(track.durationMs)}</span>
      </div>
    </div>
  );
}
