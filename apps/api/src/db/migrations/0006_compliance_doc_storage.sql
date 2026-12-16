ALTER TABLE "compliance_documents" ADD COLUMN IF NOT EXISTS "content_type" text DEFAULT 'application/pdf' NOT NULL;
--> statement-breakpoint
ALTER TABLE "compliance_documents" ADD COLUMN IF NOT EXISTS "file_size_bytes" bigint DEFAULT 0 NOT NULL;
