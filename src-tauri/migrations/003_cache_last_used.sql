-- Recency for the cache cap; existing rows start from when they were cached.
ALTER TABLE cached_lyrics ADD COLUMN last_used INTEGER NOT NULL DEFAULT 0;
UPDATE cached_lyrics SET last_used = created_at;
CREATE INDEX IF NOT EXISTS cached_lyrics_last_used ON cached_lyrics (last_used);
