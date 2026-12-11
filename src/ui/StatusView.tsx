import { lyraCommands } from "../lyraCommands";
import { useLyraState } from "../useLyraState";
import { statusScreen, type StatusScreen } from "./statusScreen";
import "./StatusView.css";

interface Action {
  label: string;
  run: () => void;
}

interface Screen {
  title: string;
  actions?: Action[];
  // Fades in after a delay, so a quick answer never flashes it.
  delayed?: boolean;
}

const SCREENS: Record<Exclude<StatusScreen, "lyrics" | "blank">, Screen> = {
  "nothing-playing": {
    title: "Nothing playing",
    actions: [{ label: "Open Spotify", run: lyraCommands.openSpotify }],
  },
  fetching: { title: "Fetching…", delayed: true },
  "still-looking": { title: "Still looking…" },
  "no-lyrics": {
    title: "No lyrics found",
    actions: [
      { label: "Try again", run: lyraCommands.retryLookup },
      { label: "Stop searching", run: lyraCommands.stopSearching },
    ],
  },
  failed: {
    title: "Couldn't load lyrics",
    actions: [{ label: "Try again", run: lyraCommands.retryLookup }],
  },
  instrumental: { title: "♪" },
  "instrumental-override": {
    title: "♪",
    actions: [{ label: "Search again", run: lyraCommands.searchAgain }],
  },
};

// Everything the lyric area shows when there are no lines; centred in whatever box it gets.
export function StatusView() {
  const state = useLyraState();
  const screenId = statusScreen(state);
  const screen = screenId === "lyrics" || screenId === "blank" ? null : SCREENS[screenId];

  return (
    <div className="status-view">
      {screen && (
        // Keyed by song too, so the delayed fade restarts when the next song is fetched.
        <div
          key={`${state.track?.key ?? ""}:${screenId}`}
          className={`status-body${screen.delayed ? " status-body--delayed" : ""}`}
        >
          <p className={`status-title${screen.delayed ? " status-title--quiet" : ""}`}>
            {screen.title}
          </p>
          {screen.actions && (
            <div className="status-actions">
              {screen.actions.map((a) => (
                <button key={a.label} type="button" className="status-button" onClick={a.run}>
                  {a.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
