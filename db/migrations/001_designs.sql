CREATE TABLE IF NOT EXISTS designs (
    id text PRIMARY KEY,
    title text NOT NULL DEFAULT 'Untitled' CHECK (length(title) <= 120),
    graph jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS designs_created_at_idx ON designs (created_at DESC);
