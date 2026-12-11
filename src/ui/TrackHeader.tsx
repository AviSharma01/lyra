import { useEffect, useState } from "react";
import { useLyraState } from "../useLyraState";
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

  return (
    <div className="track-header" data-tauri-drag-region>
      <div className="track-row" data-tauri-drag-region>
        {track.artwork && <img className="track-art" src={track.artwork} alt="" />}
        <div className="track-text" data-tauri-drag-region>
          <p className="track-title">{track.title}</p>
          <p className="track-artist">{track.artist}</p>
        </div>
        {lyrics.status === "ready" && !lyrics.synced && (
          <span className="unsynced-badge">Unsynced</span>
        )}
        <TranslatingPill />
      </div>
      <div className="progress-bar">
        <div className="progress-fill" style={{ width: `${progress * 100}%` }} />
      </div>
      <div className="track-times" data-tauri-drag-region>
        <span>{formatTime(position)}</span>
        <span>{formatTime(track.durationMs)}</span>
      </div>
    </div>
  );
}
