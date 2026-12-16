ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "model_name" text;
--> statement-breakpoint
ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "parcel_number" text;
--> statement-breakpoint
ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "zoning" text;
--> statement-breakpoint
ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "lot_area_sq_ft" integer;
--> statement-breakpoint
ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "lot_price_cents" bigint;
--> statement-breakpoint
ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "porch_sq_ft" integer;
--> statement-breakpoint
ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "rear_porch_sq_ft" integer;
--> statement-breakpoint
ALTER TABLE "homes" ADD COLUMN IF NOT EXISTS "takeoff_metrics_json" jsonb;
--> statement-breakpoint
ALTER TABLE "home_plan_revisions" ADD COLUMN IF NOT EXISTS "content_type" text DEFAULT 'application/pdf' NOT NULL;
--> statement-breakpoint
ALTER TABLE "home_plan_revisions" ADD COLUMN IF NOT EXISTS "is_redline" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "home_plan_revisions" ADD COLUMN IF NOT EXISTS "notes" text;
--> statement-breakpoint
ALTER TABLE "estimate_lines" ADD COLUMN IF NOT EXISTS "base_budget_cents" bigint;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "quote_kind" text DEFAULT 'base_bid' NOT NULL;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "revision_number" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "parent_quote_id" uuid;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "vendor_quote_number" text;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "vendor_quote_date" date;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "valid_until" date;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "base_amount_cents" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "tax_cents" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "delivery_cents" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "allowance_cents" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "payment_terms" text;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "exclusions" text;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "options_json" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN IF NOT EXISTS "cost_code_splits_json" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "parent_po_id" uuid;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "po_kind" text DEFAULT 'contract' NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "po_title" text;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "scheduled_completion" date;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "selections_json" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "line_items_json" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "quote_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"quote_id" uuid NOT NULL,
	"attachment_type" text NOT NULL,
	"file_name" text NOT NULL,
	"content_type" text DEFAULT 'application/pdf' NOT NULL,
	"file_size_bytes" bigint NOT NULL,
	"storage_key" text NOT NULL,
	"revision_label" text DEFAULT 'Rev 1' NOT NULL,
	"uploaded_by" uuid,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'quotes_parent_quote_id_quotes_id_fk') THEN
		ALTER TABLE "quotes" ADD CONSTRAINT "quotes_parent_quote_id_quotes_id_fk" FOREIGN KEY ("parent_quote_id") REFERENCES "public"."quotes"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'purchase_orders_parent_po_id_purchase_orders_id_fk') THEN
		ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_parent_po_id_purchase_orders_id_fk" FOREIGN KEY ("parent_po_id") REFERENCES "public"."purchase_orders"("id") ON DELETE set null ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'quote_attachments_quote_id_quotes_id_fk') THEN
		ALTER TABLE "quote_attachments" ADD CONSTRAINT "quote_attachments_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_home_plan_revisions_home_id" ON "home_plan_revisions" ("home_id", "uploaded_at" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_quotes_parent_quote_id" ON "quotes" ("parent_quote_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_quotes_home_cost_code" ON "quotes" ("home_id", "cost_code");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_purchase_orders_parent_po_id" ON "purchase_orders" ("parent_po_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_purchase_orders_home_kind" ON "purchase_orders" ("home_id", "po_kind");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_quote_attachments_quote_id" ON "quote_attachments" ("quote_id", "uploaded_at" DESC);
