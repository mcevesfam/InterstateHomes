import {
  pgTable,
  uuid,
  text,
  integer,
  boolean,
  numeric,
  bigint,
  timestamp,
  jsonb,
} from 'drizzle-orm/pg-core';
import type { HomeTakeoffMetrics } from '@interstate/shared';

export const costClassifications = pgTable('cost_classifications', {
  code: text('code').primaryKey(), // e.g. "7.1" .. "7.11"
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull(),
});

export const costCodes = pgTable('cost_codes', {
  code: text('code').primaryKey(), // Stored strictly as text ("00L", "03", "93")
  name: text('name').notNull(),
  classificationCode: text('classification_code')
    .notNull()
    .references(() => costClassifications.code),
  sortOrder: integer('sort_order').notNull(),
  estimateBuiltFrom: text('estimate_built_from').notNull(),
  pricingSourcesJson: jsonb('pricing_sources_json').$type<string[]>().notNull(),
  isInternalOnly: boolean('is_internal_only').notNull().default(false),
  isEstimateable: boolean('is_estimateable').notNull().default(true),
  requiresUtahLicense: boolean('requires_utah_license').notNull().default(false),
  allowedSubLinesJson: jsonb('allowed_sub_lines_json').$type<string[]>().notNull(),
  active: boolean('active').notNull().default(true),
});

export const subdivisions = pgTable('subdivisions', {
  code: text('code').primaryKey(), // e.g. CH, LK, NS, PS, ZV, SH
  name: text('name').notNull(),
  city: text('city').notNull(),
  jurisdiction: text('jurisdiction').notNull(),
  defaultHoaFeeCents: integer('default_hoa_fee_cents').notNull().default(0),
  active: boolean('active').notNull().default(true),
});

export const planLibrary = pgTable('plan_library', {
  id: uuid('id').defaultRandom().primaryKey(),
  planName: text('plan_name').notNull().unique(),
  modelName: text('model_name'),
  defaultElevation: text('default_elevation').notNull().default('Standard'),
  defaultGarageHanding: text('default_garage_handing').notNull().default('Right'),
  baseFinishedSqFt: integer('base_finished_sq_ft').notNull(),
  baseGarageSqFt: integer('base_garage_sq_ft').notNull().default(0),
  porchSqFt: integer('porch_sq_ft'),
  rearPorchSqFt: integer('rear_porch_sq_ft'),
  bedrooms: integer('bedrooms').notNull().default(3),
  baths: numeric('baths', { precision: 4, scale: 1 }).notNull().default('2.5'),
  stories: integer('stories').notNull().default(1),
  plateHeightFt: numeric('plate_height_ft', { precision: 5, scale: 2 }).notNull().default('9'),
  roofPitch: text('roof_pitch').notNull().default('5:12'),
  exteriorFinishMix: text('exterior_finish_mix').notNull().default('Stucco + Stone'),
  defaultTakeoffMetricsJson: jsonb('default_takeoff_metrics_json').$type<HomeTakeoffMetrics>(),
  masterPlanFileName: text('master_plan_file_name'),
  masterPlanStorageKey: text('master_plan_storage_key'),
  masterPlanContentType: text('master_plan_content_type'),
  masterPlanFileSizeBytes: bigint('master_plan_file_size_bytes', { mode: 'number' }),
  notes: text('notes'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const planLibraryQuantities = pgTable('plan_library_quantities', {
  id: uuid('id').defaultRandom().primaryKey(),
  planId: uuid('plan_id')
    .notNull()
    .references(() => planLibrary.id, { onDelete: 'cascade' }),
  costCode: text('cost_code')
    .notNull()
    .references(() => costCodes.code),
  quantity: numeric('quantity', { precision: 14, scale: 3 }).notNull().default('1'),
  unit: text('unit').notNull().default('LS'),
  sourceNote: text('source_note'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
