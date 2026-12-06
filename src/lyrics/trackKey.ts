// Duration is part of the identity because Spotify can briefly report a wrong duration
// after a track change; the corrected duration must produce a new key so the lookup reruns.
export function trackKey(p: {
  track: string;
  artist: string;
  duration_ms: number;
}): string {
  return `${p.track}::${p.artist}::${Math.round(p.duration_ms / 1000)}`;
}
