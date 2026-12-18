import { GoogleGenAI, Type, type Schema } from '@google/genai';
import {
  extractedPlanSpecsSchema,
  type ExtractedPlanSpecs,
} from '@interstate/shared';

const MAX_EXTRACT_BYTES = 20 * 1024 * 1024; // 20 MB

const FILENAME_FALLBACK_NOTE =
  'Plan PDF uploaded and staged. Automatic reading of dimensions inside PDF sheets requires GEMINI_API_KEY on the API server — review or pick a Standard Plan from the dropdown to auto-populate specs.';

let aiSingleton: GoogleGenAI | null = null;

function shouldUseLiveGemini(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim()) && process.env.NODE_ENV !== 'test';
}

function getGenAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  if (!aiSingleton) {
    aiSingleton = new GoogleGenAI({ apiKey });
  }
  return aiSingleton;
}

function getPlanExtractModel(): string {
  return (
    process.env.GEMINI_PLAN_MODEL?.trim() ||
    process.env.GEMINI_FEEDBACK_MODEL?.trim() ||
    'gemini-2.5-flash'
  );
}

const PLAN_SPECS_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    planName: { type: Type.STRING, nullable: true },
    modelName: { type: Type.STRING, nullable: true },
    elevation: { type: Type.STRING, nullable: true },
    garageHanding: {
      type: Type.STRING,
      enum: ['Left', 'Right', 'Detached', 'N/A'],
      nullable: true,
    },
    finishedSqFt: { type: Type.NUMBER, nullable: true },
    garageSqFt: { type: Type.NUMBER, nullable: true },
    porchSqFt: { type: Type.NUMBER, nullable: true },
    rearPorchSqFt: { type: Type.NUMBER, nullable: true },
    bedrooms: { type: Type.NUMBER, nullable: true },
    baths: { type: Type.NUMBER, nullable: true },
    stories: { type: Type.NUMBER, nullable: true },
    plateHeightFt: { type: Type.NUMBER, nullable: true },
    roofPitch: { type: Type.STRING, nullable: true },
    exteriorFinishMix: { type: Type.STRING, nullable: true },
    lotAreaSqFt: { type: Type.NUMBER, nullable: true },
    parcelNumber: { type: Type.STRING, nullable: true },
    zoning: { type: Type.STRING, nullable: true },
    takeoffMetrics: {
      type: Type.OBJECT,
      nullable: true,
      properties: {
        plumbingFixtures: { type: Type.NUMBER, nullable: true },
        carpetSqFt: { type: Type.NUMBER, nullable: true },
        lvpSqFt: { type: Type.NUMBER, nullable: true },
        floorTileSqFt: { type: Type.NUMBER, nullable: true },
        kitchenCtopSqFt: { type: Type.NUMBER, nullable: true },
        kitchenSplashSqFt: { type: Type.NUMBER, nullable: true },
        bathCtopSqFt: { type: Type.NUMBER, nullable: true },
        bathSplashSqFt: { type: Type.NUMBER, nullable: true },
        concreteFlatworkSqFt: { type: Type.NUMBER, nullable: true },
        wallTileLf: { type: Type.NUMBER, nullable: true },
        exteriorStoneSqFt: { type: Type.NUMBER, nullable: true },
        exteriorLf: { type: Type.NUMBER, nullable: true },
        cabinetCount: { type: Type.NUMBER, nullable: true },
      },
    },
    notes: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
    },
  },
};

const VALID_GARAGE_HANDINGS = new Set(['Left', 'Right', 'Detached', 'N/A']);

function clampOptionalString(val: unknown, maxLen: number): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function sanitizeOptionalNumber(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

function sanitizeTakeoffMetrics(raw: unknown): Record<string, number> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const cleaned: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      cleaned[key] = val;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

function buildFilenameFallback(
  fileName: string,
  knownPlanNames: string[],
  extraNotes: string[] = []
): ExtractedPlanSpecs {
  const lowerName = fileName.toLowerCase();
  const sortedKnown = [...knownPlanNames]
    .map((n) => n.trim())
    .filter((n) => n.length > 0)
    .sort((a, b) => b.length - a.length);

  const matchedPlan = sortedKnown.find((candidate) =>
    lowerName.includes(candidate.toLowerCase())
  );

  let finishedSqFt: number | null = null;
  const sqFtMatch = fileName.match(/\b(\d{3,5}(?:,\d{3})?)\s*(?:sq\.?\s*ft\.?|sqft|sf)\b/i);
  if (sqFtMatch?.[1]) {
    const parsedSqFt = Number.parseInt(sqFtMatch[1].replace(/,/g, ''), 10);
    if (Number.isFinite(parsedSqFt) && parsedSqFt > 0) {
      finishedSqFt = parsedSqFt;
    }
  }

  return extractedPlanSpecsSchema.parse({
    planName: matchedPlan ?? null,
    modelName: matchedPlan ?? null,
    elevation: null,
    garageHanding: null,
    finishedSqFt,
    garageSqFt: null,
    porchSqFt: null,
    rearPorchSqFt: null,
    bedrooms: null,
    baths: null,
    stories: null,
    plateHeightFt: null,
    roofPitch: null,
    exteriorFinishMix: null,
    lotAreaSqFt: null,
    parcelNumber: null,
    zoning: null,
    takeoffMetrics: null,
    extractionSource: 'filename_fallback',
    notes: [FILENAME_FALLBACK_NOTE, ...extraNotes],
  });
}

export async function extractPlanSpecsFromBuffer(input: {
  buffer: Buffer;
  contentType: string;
  fileName: string;
  knownPlanNames?: string[];
}): Promise<ExtractedPlanSpecs> {
  if (input.buffer.byteLength > MAX_EXTRACT_BYTES) {
    throw new Error('Plan file exceeds the 20 MB maximum size for automated spec extraction.');
  }

  const knownPlanNames = input.knownPlanNames ?? [];

  if (!shouldUseLiveGemini()) {
    return buildFilenameFallback(input.fileName, knownPlanNames);
  }

  const client = getGenAiClient();
  if (!client) {
    return buildFilenameFallback(input.fileName, knownPlanNames);
  }

  try {
    const knownHint =
      knownPlanNames.length > 0
        ? `Known standard plan names in library: ${knownPlanNames.slice(0, 50).join(', ')}.`
        : '';

    const prompt = [
      'Extract residential construction plan specifications from the attached plan cover sheet, title block, or area tabulation.',
      'Return ONLY values that are clearly printed in the document. NEVER guess, infer, or estimate unprinted values — return null for any field not explicitly shown.',
      `Uploaded file name: ${input.fileName}`,
      knownHint,
      'Fields to extract when explicitly printed:',
      '- planName, modelName, elevation, garageHanding (Left | Right | Detached | N/A)',
      '- finishedSqFt, garageSqFt, porchSqFt, rearPorchSqFt',
      '- bedrooms, baths, stories, plateHeightFt, roofPitch (e.g. "5:12"), exteriorFinishMix',
      '- lotAreaSqFt, parcelNumber, zoning',
      '- takeoffMetrics (only if an explicit takeoff/finish table is printed)',
      '- notes: short array of factual notes about what sheets/blocks were read or omitted.',
    ]
      .filter(Boolean)
      .join('\n');

    const res = await client.models.generateContent({
      model: getPlanExtractModel(),
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: input.contentType,
                data: input.buffer.toString('base64'),
              },
            },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: PLAN_SPECS_RESPONSE_SCHEMA,
        maxOutputTokens: 2048,
        temperature: 0.1,
      },
    });

    const rawText = res.text?.trim();
    if (!rawText) {
      return buildFilenameFallback(input.fileName, knownPlanNames, [
        'Gemini returned an empty response; fell back to filename matching.',
      ]);
    }

    const parsedJson = JSON.parse(rawText) as Record<string, unknown>;
    const normalizedNotes = Array.isArray(parsedJson.notes)
      ? parsedJson.notes
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          .map((n) => n.trim().slice(0, 500))
      : [];

    const rawHanding = clampOptionalString(parsedJson.garageHanding, 20);

    return extractedPlanSpecsSchema.parse({
      planName: clampOptionalString(parsedJson.planName, 120),
      modelName: clampOptionalString(parsedJson.modelName, 120),
      elevation: clampOptionalString(parsedJson.elevation, 60),
      garageHanding: rawHanding && VALID_GARAGE_HANDINGS.has(rawHanding) ? rawHanding : null,
      finishedSqFt: sanitizeOptionalNumber(parsedJson.finishedSqFt),
      garageSqFt: sanitizeOptionalNumber(parsedJson.garageSqFt),
      porchSqFt: sanitizeOptionalNumber(parsedJson.porchSqFt),
      rearPorchSqFt: sanitizeOptionalNumber(parsedJson.rearPorchSqFt),
      bedrooms: sanitizeOptionalNumber(parsedJson.bedrooms),
      baths: sanitizeOptionalNumber(parsedJson.baths),
      stories: sanitizeOptionalNumber(parsedJson.stories),
      plateHeightFt: sanitizeOptionalNumber(parsedJson.plateHeightFt),
      roofPitch: clampOptionalString(parsedJson.roofPitch, 20),
      exteriorFinishMix: clampOptionalString(parsedJson.exteriorFinishMix, 200),
      lotAreaSqFt: sanitizeOptionalNumber(parsedJson.lotAreaSqFt),
      parcelNumber: clampOptionalString(parsedJson.parcelNumber, 64),
      zoning: clampOptionalString(parsedJson.zoning, 64),
      takeoffMetrics: sanitizeTakeoffMetrics(parsedJson.takeoffMetrics),
      extractionSource: 'gemini',
      notes: normalizedNotes,
    });
  } catch {
    return buildFilenameFallback(input.fileName, knownPlanNames, [
      'AI sheet reading encountered an error; fell back to filename matching. Verify fields manually.',
    ]);
  }
}
