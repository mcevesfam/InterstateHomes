import { z } from 'zod';
import { isCostCodeTextValid } from './cost-codes.js';

export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format.');

export const costCodeTextSchema = z
  .string()
  .min(2)
  .max(8)
  .refine((val) => isCostCodeTextValid(val), {
    message: 'Cost code must be a valid Section 7 cost code stored as text (e.g. "03", "00L").',
  });

export const homeTakeoffMetricsSchema = z.object({
  plumbingFixtures: z.number().nonnegative().optional(),
  carpetSqFt: z.number().nonnegative().optional(),
  lvpSqFt: z.number().nonnegative().optional(),
  floorTileSqFt: z.number().nonnegative().optional(),
  kitchenCtopSqFt: z.number().nonnegative().optional(),
  kitchenSplashSqFt: z.number().nonnegative().optional(),
  bathCtopSqFt: z.number().nonnegative().optional(),
  bathSplashSqFt: z.number().nonnegative().optional(),
  concreteFlatworkSqFt: z.number().nonnegative().optional(),
  wallTileLf: z.number().nonnegative().optional(),
  exteriorStoneSqFt: z.number().nonnegative().optional(),
  exteriorLf: z.number().nonnegative().optional(),
  cabinetCount: z.number().nonnegative().optional(),
});
export type HomeTakeoffMetrics = z.infer<typeof homeTakeoffMetricsSchema>;

export const HOME_PLAN_REVISION_FILE_TYPES = [
  'plan_set',
  'redlines',
  'site_map',
  'engineering',
  'engineering_calcs',
  'truss_design',
  'specs',
  'selections',
  'soils_geotech',
  'other',
] as const;

export const homePlanRevisionFileTypeSchema = z.enum(HOME_PLAN_REVISION_FILE_TYPES);
export type HomePlanRevisionFileType = z.infer<typeof homePlanRevisionFileTypeSchema>;

export const HOME_PLAN_REVISION_FILE_TYPE_LABELS: Record<HomePlanRevisionFileType, string> = {
  plan_set: 'Plan Set',
  redlines: 'Redlines',
  site_map: 'Site Map / Plot Plan',
  engineering: 'Engineering Plans',
  engineering_calcs: 'Engineering Calcs',
  truss_design: 'Truss Designs',
  specs: 'Specs',
  selections: 'Selections',
  soils_geotech: 'Soils / Geotech',
  other: 'Other Plan Doc',
};

export const initialPlanUploadSchema = z.object({
  fileName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
  fileSizeBytes: z.number().int().positive(),
  storageKey: z.string().min(1).max(500),
  fileType: homePlanRevisionFileTypeSchema.default('plan_set'),
  revisionLabel: z.string().min(1).max(60).default('Initial Plan Set'),
});

export const createHomeSchema = z.object({
  subdivisionCode: z.string().min(2).max(10),
  lot: z.string().min(1).max(20),
  address: z.string().min(3).max(200),
  planName: z.string().min(1).max(120),
  elevation: z.string().min(1).max(60).default('Standard'),
  garageHanding: z.enum(['Left', 'Right', 'Detached', 'N/A']).default('Right'),
  optionsSelected: z.array(z.string()).default([]),
  finishedSqFt: z.number().int().positive(),
  garageSqFt: z.number().int().nonnegative().default(0),
  bedrooms: z.number().int().positive().default(3),
  baths: z.number().positive().default(2.5),
  stories: z.number().int().positive().default(1),
  plateHeightFt: z.number().positive().default(9),
  roofPitch: z.string().min(1).max(20).default('6:12'),
  exteriorFinishMix: z.string().max(200).default('Stucco + Stone'),
  planLibraryId: z.string().optional(),
  modelName: z.string().max(120).nullable().optional(),
  parcelNumber: z.string().max(64).nullable().optional(),
  zoning: z.string().max(64).nullable().optional(),
  lotAreaSqFt: z.number().int().nonnegative().nullable().optional(),
  lotPriceCents: z.number().int().nonnegative().nullable().optional(),
  porchSqFt: z.number().int().nonnegative().nullable().optional(),
  rearPorchSqFt: z.number().int().nonnegative().nullable().optional(),
  takeoffMetrics: homeTakeoffMetricsSchema.nullable().optional(),
  initialPlanUpload: initialPlanUploadSchema.nullable().optional(),
});

export const updateHomeSchema = z.object({
  address: z.string().min(3).max(200).optional(),
  planName: z.string().min(1).max(120).optional(),
  elevation: z.string().min(1).max(60).optional(),
  garageHanding: z.enum(['Left', 'Right', 'Detached', 'N/A']).optional(),
  optionsSelected: z.array(z.string()).optional(),
  finishedSqFt: z.number().int().positive().optional(),
  garageSqFt: z.number().int().nonnegative().optional(),
  bedrooms: z.number().int().positive().optional(),
  baths: z.number().positive().optional(),
  stories: z.number().int().positive().optional(),
  plateHeightFt: z.number().positive().optional(),
  roofPitch: z.string().min(1).max(20).optional(),
  exteriorFinishMix: z.string().max(200).optional(),
  modelName: z.string().max(120).nullable().optional(),
  parcelNumber: z.string().max(64).nullable().optional(),
  zoning: z.string().max(64).nullable().optional(),
  lotAreaSqFt: z.number().int().nonnegative().nullable().optional(),
  lotPriceCents: z.number().int().nonnegative().nullable().optional(),
  porchSqFt: z.number().int().nonnegative().nullable().optional(),
  rearPorchSqFt: z.number().int().nonnegative().nullable().optional(),
  takeoffMetrics: homeTakeoffMetricsSchema.nullable().optional(),
});

export const planLibraryUploadUrlSchema = z.object({
  fileName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
  fileSizeBytes: z.number().int().positive(),
  purpose: z.enum(['library', 'intake']).default('intake'),
});

export const createPlanLibrarySchema = z.object({
  planName: z.string().min(1).max(120),
  modelName: z.string().max(120).nullable().optional(),
  defaultElevation: z.string().min(1).max(60).default('Standard'),
  defaultGarageHanding: z.enum(['Left', 'Right', 'Detached', 'N/A']).default('Right'),
  baseFinishedSqFt: z.number().int().positive(),
  baseGarageSqFt: z.number().int().nonnegative().default(0),
  porchSqFt: z.number().int().nonnegative().nullable().optional(),
  rearPorchSqFt: z.number().int().nonnegative().nullable().optional(),
  bedrooms: z.number().int().positive().default(3),
  baths: z.number().positive().default(2.5),
  stories: z.number().int().positive().default(1),
  plateHeightFt: z.number().positive().default(9),
  roofPitch: z.string().min(1).max(20).default('5:12'),
  exteriorFinishMix: z.string().max(200).default('Stucco + Stone'),
  defaultTakeoffMetrics: homeTakeoffMetricsSchema.nullable().optional(),
  masterPlanFileName: z.string().max(255).nullable().optional(),
  masterPlanStorageKey: z.string().max(500).nullable().optional(),
  masterPlanContentType: z.string().max(120).nullable().optional(),
  masterPlanFileSizeBytes: z.number().int().nonnegative().nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

export const updatePlanLibrarySchema = createPlanLibrarySchema.partial();

export const extractPlanSpecsRequestSchema = z.object({
  storageKey: z.string().min(1).max(500),
  fileName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
});

export const extractedPlanSpecsSchema = z.object({
  planName: z.string().max(120).nullable().optional(),
  modelName: z.string().max(120).nullable().optional(),
  elevation: z.string().max(60).nullable().optional(),
  garageHanding: z.enum(['Left', 'Right', 'Detached', 'N/A']).nullable().optional(),
  finishedSqFt: z.number().nonnegative().nullable().optional(),
  garageSqFt: z.number().nonnegative().nullable().optional(),
  porchSqFt: z.number().nonnegative().nullable().optional(),
  rearPorchSqFt: z.number().nonnegative().nullable().optional(),
  bedrooms: z.number().nonnegative().nullable().optional(),
  baths: z.number().nonnegative().nullable().optional(),
  stories: z.number().nonnegative().nullable().optional(),
  plateHeightFt: z.number().nonnegative().nullable().optional(),
  roofPitch: z.string().max(20).nullable().optional(),
  exteriorFinishMix: z.string().max(200).nullable().optional(),
  lotAreaSqFt: z.number().nonnegative().nullable().optional(),
  parcelNumber: z.string().max(64).nullable().optional(),
  zoning: z.string().max(64).nullable().optional(),
  takeoffMetrics: homeTakeoffMetricsSchema.nullable().optional(),
  extractionSource: z.enum(['gemini', 'filename_fallback']),
  notes: z.array(z.string()).default([]),
});
export type ExtractedPlanSpecs = z.infer<typeof extractedPlanSpecsSchema>;

export interface PlanLibraryItemDTO {
  id: string;
  planName: string;
  modelName: string | null;
  defaultElevation: string;
  defaultGarageHanding: 'Left' | 'Right' | 'Detached' | 'N/A' | string;
  baseFinishedSqFt: number;
  baseGarageSqFt: number;
  porchSqFt: number | null;
  rearPorchSqFt: number | null;
  bedrooms: number;
  baths: number;
  stories: number;
  plateHeightFt: number;
  roofPitch: string;
  exteriorFinishMix: string;
  defaultTakeoffMetrics: HomeTakeoffMetrics | null;
  masterPlanFileName: string | null;
  masterPlanStorageKey: string | null;
  masterPlanContentType: string | null;
  masterPlanFileSizeBytes: number | null;
  hasMasterPlanFile: boolean;
  quantityCount: number;
  notes: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export const planLibraryQuantityInputSchema = z.object({
  costCode: costCodeTextSchema,
  quantity: z.number().positive(),
  unit: z.string().min(1).max(32).default('LS'),
  sourceNote: z.string().max(500).nullable().optional(),
});

export const replacePlanLibraryQuantitiesSchema = z.object({
  quantities: z.array(planLibraryQuantityInputSchema).max(200),
});

export interface PlanLibraryQuantityDTO {
  id: string;
  planId: string;
  costCode: string;
  costCodeName: string;
  classificationCode: string;
  classificationName: string;
  quantity: number;
  unit: string;
  sourceNote: string | null;
  updatedAt: string;
}

export const saveHomeToPlanLibrarySchema = z
  .object({
    mode: z.enum(['create', 'update']),
    targetPlanId: z.string().min(1).max(120).optional(),
    planName: z.string().min(1).max(120).optional(),
    notes: z.string().max(2000).nullable().optional(),
    includeQuantities: z.boolean().default(true),
  })
  .refine(
    (d) => (d.mode === 'update' ? Boolean(d.targetPlanId?.trim()) : Boolean(d.planName?.trim())),
    {
      message: 'Provide targetPlanId when updating an existing plan, or planName when creating a new plan.',
    }
  );

export const createHomePlanRevisionSchema = z.object({
  revisionLabel: z.string().min(1).max(60),
  fileType: homePlanRevisionFileTypeSchema,
  fileName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
  fileSizeBytes: z.number().int().nonnegative(),
  storageKey: z.string().min(1).max(500),
  isRedline: z.boolean().default(false),
  notes: z.string().max(1000).optional(),
});

export const updateHomePlanRevisionSchema = z.object({
  revisionLabel: z.string().min(1).max(60).optional(),
  fileType: homePlanRevisionFileTypeSchema.optional(),
  isRedline: z.boolean().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

export const updateEstimateLineSchema = z.object({
  quantity: z.number().nonnegative().optional(),
  unit: z.string().min(1).max(32).optional(),
  pricingSource: z.enum(['sub', 'supplier', 'fixed', 'allowance', 'none']).optional(),
  selectedSubId: z.string().nullable().optional(),
  baseBudgetCents: z.number().int().nonnegative().optional(),
  unitPriceCents: z.number().int().nonnegative().optional(),
  fixedAmountCents: z.number().int().nonnegative().optional(),
  isAllowanceOrFixed: z.boolean().optional(),
  notes: z.string().max(1000).optional(),
  showOnHomeownerPdf: z.boolean().optional(),
});

export const createSubcontractorSchema = z.object({
  legalName: z.string().min(2).max(200),
  dbaName: z.string().max(200).optional(),
  companyType: z.enum(['subcontractor', 'supplier', 'both']),
  address: z.string().max(300).optional(),
  mainPhone: z.string().max(30).optional(),
  website: z.string().max(200).optional(),
  primaryContactName: z.string().min(1).max(120).optional(),
  primaryContactEmail: z.string().email().max(200).optional(),
  primaryContactPhone: z.string().max(30).optional(),
  hasVehiclesOnSite: z.boolean().default(true),
  costCodesServed: z.array(costCodeTextSchema).min(1),
  subdivisionsServed: z.array(z.string()).default(['ALL']),
  paymentTermsNetDays: z.number().int().nonnegative().default(30),
  retainagePercent: z.number().min(0).max(20).default(0),
});

export const poSelectionItemSchema = z.object({
  category: z.string().min(1).max(120),
  value: z.string().min(1).max(300),
  notes: z.string().max(500).optional(),
});
export type PoSelectionItem = z.infer<typeof poSelectionItemSchema>;

export const poLineItemSchema = z.object({
  costCode: costCodeTextSchema,
  costType: z.string().max(60).optional(),
  description: z.string().min(1).max(500),
  quantity: z.number().nonnegative(),
  unit: z.string().min(1).max(32),
  unitCostCents: z.number().int(),
  priceCents: z.number().int(),
});
export type PoLineItem = z.infer<typeof poLineItemSchema>;

export const poKindSchema = z.enum(['contract', 'selection_release', 'change_order']);
export type PoKind = z.infer<typeof poKindSchema>;

export const createPurchaseOrderSchema = z
  .object({
    homeId: z.string().min(1),
    costCode: costCodeTextSchema,
    subId: z.string().min(1),
    poType: z.enum(['subcontractor', 'supplier']),
    scopeSummary: z.string().trim().max(2000).optional().default(''),
    totalCents: z.number().int().nonnegative(),
    planRevision: z.string().min(1).max(40).default('Rev 1'),
    splitScopeOverrideReason: z.string().max(500).optional(),
    quoteId: z.string().min(1).optional(),
    parentPoId: z.string().min(1).optional(),
    poKind: poKindSchema.default('contract'),
    poTitle: z.string().max(200).optional(),
    scheduledCompletion: isoDateSchema.optional(),
    selections: z.array(poSelectionItemSchema).default([]),
    lineItems: z.array(poLineItemSchema).default([]),
  })
  .superRefine((data, ctx) => {
    const hasSelections = data.poKind === 'selection_release' && data.selections.length > 0;
    if (!hasSelections && data.scopeSummary.trim().length < 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['scopeSummary'],
        message: 'Scope summary must be at least 3 characters.',
      });
    }
  });

export const quoteKindSchema = z.enum(['base_bid', 'revision', 'supplemental_extra']);
export type QuoteKind = z.infer<typeof quoteKindSchema>;

export const quoteOptionItemSchema = z.object({
  id: z.string().min(1).max(100),
  label: z.string().min(1).max(200),
  amountCents: z.number().int(), // positive = upgrade, negative = deduct
  kind: z.enum(['upgrade', 'deduct', 'conditional', 'tier']),
  selected: z.boolean(),
  notes: z.string().max(500).optional(),
});
export type QuoteOptionItem = z.infer<typeof quoteOptionItemSchema>;

export const quoteCostCodeSplitSchema = z.object({
  costCode: costCodeTextSchema,
  amountCents: z.number().int().nonnegative(),
  label: z.string().max(200).optional(),
});
export type QuoteCostCodeSplit = z.infer<typeof quoteCostCodeSplitSchema>;

export const quoteAttachmentTypeSchema = z.enum([
  'bid_pdf',
  'layout',
  'spec_sheet',
  'addendum',
]);
export type QuoteAttachmentType = z.infer<typeof quoteAttachmentTypeSchema>;

export interface QuoteAttachmentDTO {
  id: string;
  quoteId: string;
  attachmentType: QuoteAttachmentType;
  fileName: string;
  contentType: string;
  fileSizeBytes: number;
  revisionLabel: string;
  uploadedAt: string;
}

export const createQuoteSchema = z.object({
  homeId: z.string().min(1),
  subCompanyId: z.string().min(1),
  costCode: costCodeTextSchema,
  responseDeadline: isoDateSchema,
  quoteKind: quoteKindSchema.default('base_bid'),
  vendorQuoteNumber: z.string().max(100).optional(),
  vendorQuoteDate: isoDateSchema.optional(),
  validUntil: isoDateSchema.optional(),
  baseAmountCents: z.number().int().nonnegative(),
  taxCents: z.number().int().nonnegative().default(0),
  deliveryCents: z.number().int().nonnegative().default(0),
  allowanceCents: z.number().int().nonnegative().default(0),
  paymentTerms: z.string().max(200).optional(),
  exclusions: z.string().max(2000).optional(),
  options: z.array(quoteOptionItemSchema).default([]),
  costCodeSplits: z.array(quoteCostCodeSplitSchema).default([]),
  proposedQuantity: z.number().nonnegative().optional(),
  comment: z.string().max(1000).optional(),
});

export const reviseQuoteSchema = z.object({
  responseDeadline: isoDateSchema.optional(),
  quoteKind: quoteKindSchema.default('revision'),
  vendorQuoteNumber: z.string().max(100).optional(),
  vendorQuoteDate: isoDateSchema.optional(),
  validUntil: isoDateSchema.optional(),
  baseAmountCents: z.number().int().nonnegative(),
  taxCents: z.number().int().nonnegative().default(0),
  deliveryCents: z.number().int().nonnegative().default(0),
  allowanceCents: z.number().int().nonnegative().default(0),
  paymentTerms: z.string().max(200).optional(),
  exclusions: z.string().max(2000).optional(),
  options: z.array(quoteOptionItemSchema).default([]),
  costCodeSplits: z.array(quoteCostCodeSplitSchema).default([]),
  proposedQuantity: z.number().nonnegative().optional(),
  comment: z.string().max(1000).optional(),
});

export const updateQuoteOptionsSchema = z.object({
  options: z.array(quoteOptionItemSchema),
  costCodeSplits: z.array(quoteCostCodeSplitSchema).optional(),
  exclusions: z.string().max(2000).optional(),
  comment: z.string().max(1000).optional(),
});

export const createQuoteAttachmentSchema = z.object({
  attachmentType: quoteAttachmentTypeSchema,
  fileName: z.string().min(1).max(255),
  contentType: z.string().min(1).max(120),
  fileSizeBytes: z.number().int().nonnegative(),
  storageKey: z.string().min(1).max(500),
  revisionLabel: z.string().min(1).max(60).default('Rev 1'),
});

export const quoteCounterSchema = z.object({
  proposedTotalCents: z.number().int().nonnegative(),
  proposedQuantity: z.number().nonnegative().optional(),
  costCodeSplits: z.array(quoteCostCodeSplitSchema).optional(),
  comment: z.string().min(2).max(1000),
});

export const quoteDecisionSchema = z.object({
  decision: z.enum(['accept', 'reject', 'renegotiate']),
  note: z.string().max(1000).optional(),
});

export interface PoPdfData {
  poNumber: string;
  poKind: PoKind;
  poType: 'subcontractor' | 'supplier';
  poTitle?: string | null;
  status: string;
  planRevision: string;
  issuedAt: string;
  scheduledCompletion?: string | null;
  masterAgreementRef?: string | null;
  parentPoNumber?: string | null;
  quoteReference?: string | null;
  homeCode: string;
  subdivisionName: string;
  lot: string;
  address: string;
  planName: string;
  elevation?: string | null;
  modelName?: string | null;
  parcelNumber?: string | null;
  vendorName: string;
  vendorAddress?: string | null;
  vendorPhone?: string | null;
  vendorContactName?: string | null;
  vendorContactEmail?: string | null;
  costCode: string;
  costCodeName: string;
  scopeSummary: string;
  totalCents: number;
  selections: PoSelectionItem[];
  lineItems: PoLineItem[];
  subSignedAt?: string | null;
  approverSignedAt?: string | null;
  approverName?: string | null;
}

export interface BudgetSheetPdfData {
  homeCode: string;
  subdivisionName: string;
  lot: string;
  address: string;
  planName: string;
  modelName?: string | null;
  elevation?: string | null;
  parcelNumber?: string | null;
  zoning?: string | null;
  finishedSqFt: number;
  garageSqFt: number;
  porchSqFt?: number | null;
  rearPorchSqFt?: number | null;
  lotAreaSqFt?: number | null;
  lotPriceCents?: number | null;
  soldAmountCents?: number | null;
  stage: string;
  estimateVersion: number;
  generatedAt: string;
  generatedBy?: string | null;
  takeoffMetrics?: HomeTakeoffMetrics | null;
  lines: Array<{
    costCode: string;
    costCodeName: string;
    classificationCode?: string;
    classificationName?: string;
    pricingSource?: string;
    selectedSubName?: string | null;
    notes?: string | null;
    baseBudgetCents: number;
    estimatedCents: number;
    estimatedFinalCents: number;
    signedPoCents: number;
    fixedCents: number;
    billsAndPosCents: number;
    finalBudgetCents: number;
    varianceCents: number;
    varianceVsBaseCents: number;
  }>;
  totalBaseBudgetCents: number;
  totalEstimatedCents: number;
  totalEstimatedFinalCents: number;
  totalSignedPoCents: number;
  totalFixedCents: number;
  totalBillsAndPosCents: number;
  totalFinalBudgetCents: number;
  totalVarianceCents: number;
  totalVarianceVsBaseCents: number;
  canApprove: boolean;
  blockingCostCodes: Array<{ costCode: string; reason: string }>;
}

export const createClarificationSchema = z.object({
  homeId: z.string().min(1),
  costCode: costCodeTextSchema,
  category: z.enum(['question', 'scope_gap', 'plan_conflict', 'price_dispute']),
  title: z.string().min(3).max(200),
  description: z.string().min(3).max(2000),
  dueDate: isoDateSchema.optional(),
});

export const updateSystemSettingsSchema = z.object({
  minPasswordLength: z.number().int().min(8).max(64).optional(),
  sessionTimeoutMinutes: z.number().int().min(5).max(480).optional(),
  inactiveDisableDays: z.number().int().min(7).max(365).optional(),
  auditRetentionYears: z.number().int().min(1).max(25).optional(),
  breachNoticeHours: z.number().int().min(1).max(168).optional(),
  maxPlanUploadMb: z.number().int().min(10).max(2048).optional(),
  warehouseRefreshSchedule: z.string().min(5).max(64).optional(),
  requireMasterAgreement: z.boolean().optional(),
  currentMasterAgreementVersion: z.string().min(1).max(32).optional(),
  defaultGlMinLimitCents: z.number().int().nonnegative().optional(),
  defaultAutoMinLimitCents: z.number().int().nonnegative().optional(),
  poNumberFormat: z.string().min(3).max(64).optional(),
});
