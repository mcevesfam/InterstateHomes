CREATE TABLE IF NOT EXISTS "user_email_aliases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
	"email" text NOT NULL,
	"google_sub" varchar(255),
	"created_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_email_aliases_email_lower_unique" ON "user_email_aliases" (lower("email"));
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_email_aliases_google_sub_unique" ON "user_email_aliases" ("google_sub") WHERE "google_sub" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_user_email_aliases_user_id" ON "user_email_aliases" ("user_id");
