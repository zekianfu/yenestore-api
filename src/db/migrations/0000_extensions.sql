-- Search on partial words (Amharic and English) and, from step 5, rental bookings that can't overlap.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS btree_gist;
