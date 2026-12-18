ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "model_name" text;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "default_elevation" text DEFAULT 'Standard' NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "default_garage_handing" text DEFAULT 'Right' NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "porch_sq_ft" integer;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "rear_porch_sq_ft" integer;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "plate_height_ft" numeric(5, 2) DEFAULT '9' NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "roof_pitch" text DEFAULT '5:12' NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "exterior_finish_mix" text DEFAULT 'Stucco + Stone' NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "default_takeoff_metrics_json" jsonb;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "master_plan_file_name" text;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "master_plan_storage_key" text;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "master_plan_content_type" text;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "master_plan_file_size_bytes" bigint;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "notes" text;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "active" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "plan_library" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
