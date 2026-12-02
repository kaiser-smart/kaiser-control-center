-- Transaction-local assertions for optimistic route updates. Rows are removed
-- in the same D1 batch; CHECK failure rolls back the entire primary mutation.
CREATE TABLE IF NOT EXISTS collection_route_mutation_guards (
  id TEXT PRIMARY KEY,
  matched INTEGER NOT NULL CONSTRAINT collection_route_mutation_conflict CHECK (matched = 1)
);
