import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage, type RGB } from 'pdf-lib';
import type { BudgetSheetPdfData, PoPdfData } from '@interstate/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let cachedInterstateLockupBlackPng: Buffer | null = null;

/**
 * Loads and caches the official Interstate Homes black lockup PNG for PDF embedding.
 */
export function loadInterstateLockupBlackPng(): Buffer {
  if (cachedInterstateLockupBlackPng) {
    return cachedInterstateLockupBlackPng;
  }

  const candidates = [
    path.resolve(__dirname, '../assets/logos/interstate-lockup-black-2x.png'),
    path.resolve(__dirname, '../../src/assets/logos/interstate-lockup-black-2x.png'),
    path.resolve(process.cwd(), 'apps/api/src/assets/logos/interstate-lockup-black-2x.png'),
    path.resolve(process.cwd(), 'src/assets/logos/interstate-lockup-black-2x.png'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      cachedInterstateLockupBlackPng = fs.readFileSync(candidate);
      return cachedInterstateLockupBlackPng;
    }
  }

  throw new Error(`Interstate Homes logo asset not found. Checked: ${candidates.join(', ')}`);
}

const LETTER_WIDTH = 612;
const LETTER_HEIGHT = 792;

const COLOR_INK = rgb(0.067, 0.067, 0.067); // #111111
const COLOR_CHARCOAL = rgb(0.231, 0.231, 0.22); // #3B3B38
const COLOR_STONE = rgb(0.373, 0.373, 0.353); // #5F5F5A
const COLOR_AMBER = rgb(0.988, 0.682, 0.102); // #FCAE1A
const COLOR_AMBER_INK = rgb(0.541, 0.353, 0); // #8A5A00
const COLOR_MIST = rgb(0.957, 0.957, 0.945); // #F4F4F1
const COLOR_RULE = rgb(0.89, 0.89, 0.871); // #E3E3DE
const COLOR_NIGHT = rgb(0.055, 0.075, 0.125); // #0E1320
const COLOR_AMBER_LIGHT = rgb(0.996, 0.953, 0.78); // #FEF3C7
const COLOR_ZEBRA = rgb(0.98, 0.98, 0.973);
const COLOR_WHITE = rgb(1, 1, 1);
const COLOR_RED = rgb(0.725, 0.11, 0.11); // #B91C1C
const COLOR_GREEN = rgb(0.082, 0.502, 0.239); // #15803D
const COLOR_BLUE_BG = rgb(0.859, 0.918, 0.996);
const COLOR_BLUE_TEXT = rgb(0.114, 0.306, 0.847);

/**
 * Normalizes any string to characters safely encodable by pdf-lib's StandardFonts (WinAnsi).
 * Prevents WinAnsi encoding exceptions on smart punctuation, dashes, bullets, emojis, or control chars.
 */
export function sanitizeWinAnsi(text: string): string {
  if (!text) return '';
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n|\r/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/\u2122/g, '(TM)')
    .replace(/[\u2014\u2013\u2212]/g, '-')
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u2033]/g, '"')
    .replace(/[\u2022\u25CF\u25E6\u25AA\u25AB]/g, '*')
    .replace(/\u2026/g, '...')
    .replace(/[\u00A0\u2007\u202F]/g, ' ')
    .replace(/\u2192/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u00D7/g, 'x')
    .replace(/\u2264/g, '<=')
    .replace(/\u2265/g, '>=')
    .replace(/\u00B1/g, '+/-')
    .replace(/[\x00-\x09\x0B-\x1F\x7F\u0080-\u009F]/g, '')
    .replace(/[^\x20-\x7E\xA0-\xFF\n]/g, '?');
}

function sanitizeWinAnsiSingleLine(text: string): string {
  return sanitizeWinAnsi(text).replace(/\n+/g, ' ');
}

function safeWidth(font: PDFFont, text: string, size: number): number {
  const safe = sanitizeWinAnsiSingleLine(text);
  return safe ? font.widthOfTextAtSize(safe, size) : 0;
}

function truncateToWidth(text: string, font: PDFFont, size: number, maxWidth: number): string {
  const safe = sanitizeWinAnsiSingleLine(text);
  if (!safe || maxWidth <= 0) return '';
  if (font.widthOfTextAtSize(safe, size) <= maxWidth) return safe;
  const ellipsis = '...';
  const ellipsisWidth = font.widthOfTextAtSize(ellipsis, size);
  if (ellipsisWidth >= maxWidth) return '';
  let end = safe.length;
  while (end > 0 && font.widthOfTextAtSize(safe.slice(0, end), size) + ellipsisWidth > maxWidth) {
    end -= 1;
  }
  return `${safe.slice(0, end).trimEnd()}${ellipsis}`;
}

function drawSafeText(
  page: PDFPage,
  text: string,
  options: { x: number; y: number; size: number; font: PDFFont; color?: RGB }
): void {
  const safe = sanitizeWinAnsiSingleLine(text);
  if (!safe) return;
  page.drawText(safe, options);
}

function drawRightText(
  page: PDFPage,
  text: string,
  rightX: number,
  options: { y: number; size: number; font: PDFFont; color?: RGB }
): void {
  const safe = sanitizeWinAnsiSingleLine(text);
  if (!safe) return;
  const w = options.font.widthOfTextAtSize(safe, options.size);
  page.drawText(safe, {
    x: rightX - w,
    y: options.y,
    size: options.size,
    font: options.font,
    color: options.color,
  });
}

function drawCenteredText(
  page: PDFPage,
  text: string,
  centerX: number,
  options: { y: number; size: number; font: PDFFont; color?: RGB }
): void {
  const safe = sanitizeWinAnsiSingleLine(text);
  if (!safe) return;
  const w = options.font.widthOfTextAtSize(safe, options.size);
  page.drawText(safe, {
    x: centerX - w / 2,
    y: options.y,
    size: options.size,
    font: options.font,
    color: options.color,
  });
}

/**
 * Word-wraps text cleanly within `maxWidth` points using WinAnsi-sanitized text.
 */
export function wrapText(text: string, font: PDFFont, fontSize: number, maxWidth: number): string[] {
  const sanitized = sanitizeWinAnsi(text);
  if (!sanitized.trim()) return [];

  const paragraphs = sanitized.split('\n');
  const lines: string[] = [];

  for (const para of paragraphs) {
    const trimmedPara = para.trim();
    if (!trimmedPara) {
      lines.push('');
      continue;
    }

    const words = trimmedPara.split(/\s+/);
    let currentLine = '';

    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (safeWidth(font, candidate, fontSize) <= maxWidth) {
        currentLine = candidate;
      } else {
        if (currentLine) {
          lines.push(currentLine);
          currentLine = '';
        }
        // Handle single tokens wider than maxWidth
        if (safeWidth(font, word, fontSize) <= maxWidth) {
          currentLine = word;
        } else {
          let chunk = '';
          for (const ch of word) {
            if (safeWidth(font, chunk + ch, fontSize) <= maxWidth) {
              chunk += ch;
            } else {
              if (chunk) lines.push(chunk);
              chunk = ch;
            }
          }
          currentLine = chunk;
        }
      }
    }

    if (currentLine) {
      lines.push(currentLine);
    }
  }

  return lines;
}

function formatCurrencyCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return '-';
  const neg = cents < 0;
  const abs = Math.abs(cents) / 100;
  const formatted = abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return neg ? `-$${formatted}` : `$${formatted}`;
}

function formatDateShort(value: string | null | undefined): string {
  if (!value) return '-';
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-');
    return `${m}/${d}/${y}`;
  }
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) return sanitizeWinAnsi(trimmed);
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  const yyyy = dt.getFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return '-';
  const dt = new Date(value);
  if (Number.isNaN(dt.getTime())) return sanitizeWinAnsi(value);
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  const yyyy = dt.getFullYear();
  const hh = String(dt.getHours()).padStart(2, '0');
  const min = String(dt.getMinutes()).padStart(2, '0');
  return `${mm}/${dd}/${yyyy} ${hh}:${min}`;
}

function formatQty(qty: number): string {
  return Number.isInteger(qty) ? qty.toFixed(2) : qty.toLocaleString('en-US', { maximumFractionDigits: 3 });
}

interface PageCursor {
  pdfDoc: PDFDocument;
  page: PDFPage;
  pages: PDFPage[];
  y: number;
  marginX: number;
  contentWidth: number;
  bottomMargin: number;
}

function createPageCursor(pdfDoc: PDFDocument, marginX: number, bottomMargin = 46): PageCursor {
  const page = pdfDoc.addPage([LETTER_WIDTH, LETTER_HEIGHT]);
  return {
    pdfDoc,
    page,
    pages: [page],
    y: LETTER_HEIGHT - 38,
    marginX,
    contentWidth: LETTER_WIDTH - marginX * 2,
    bottomMargin,
  };
}

function ensurePageSpace(
  cursor: PageCursor,
  neededHeight: number,
  onNewPage?: (page: PDFPage) => number
): void {
  if (cursor.y - neededHeight >= cursor.bottomMargin) return;
  const nextPage = cursor.pdfDoc.addPage([LETTER_WIDTH, LETTER_HEIGHT]);
  cursor.pages.push(nextPage);
  cursor.page = nextPage;
  cursor.y = onNewPage ? onNewPage(nextPage) : LETTER_HEIGHT - 42;
}

function drawPageFooters(
  pages: PDFPage[],
  font: PDFFont,
  leftLabel: string,
  marginX: number
): void {
  const total = pages.length;
  pages.forEach((p, idx) => {
    p.drawLine({
      start: { x: marginX, y: 32 },
      end: { x: LETTER_WIDTH - marginX, y: 32 },
      thickness: 0.5,
      color: COLOR_RULE,
    });
    drawSafeText(p, leftLabel, {
      x: marginX,
      y: 20,
      size: 7.5,
      font,
      color: COLOR_STONE,
    });
    drawRightText(p, `Page ${idx + 1} of ${total}`, LETTER_WIDTH - marginX, {
      y: 20,
      size: 7.5,
      font,
      color: COLOR_STONE,
    });
  });
}

export async function generatePurchaseOrderPdf(data: PoPdfData): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const logoImage = await pdfDoc.embedPng(loadInterstateLockupBlackPng());
  const logoDims = logoImage.scaleToFit(140, 40);

  const marginX = 36;
  const cursor = createPageCursor(pdfDoc, marginX, 46);
  const rightX = LETTER_WIDTH - marginX;
  const cw = cursor.contentWidth; // 540
  const headerTopY = LETTER_HEIGHT - 30;

  // Top-left: Official Interstate Homes PNG lockup + Purchase Order title + amber bar
  cursor.page.drawImage(logoImage, {
    x: marginX,
    y: headerTopY - logoDims.height,
    width: logoDims.width,
    height: logoDims.height,
  });

  drawSafeText(cursor.page, 'Purchase Order', {
    x: marginX,
    y: headerTopY - logoDims.height - 18,
    size: 16,
    font: fontBold,
    color: COLOR_INK,
  });
  cursor.page.drawRectangle({
    x: marginX,
    y: headerTopY - logoDims.height - 25.5,
    width: 46,
    height: 3.5,
    color: COLOR_AMBER,
  });

  // Top-right: Printed date & Hurricane, UT office address/phone
  const printedDate = formatDateShort(new Date().toISOString());
  drawRightText(cursor.page, `Printed: ${printedDate}`, rightX, {
    y: headerTopY - 10,
    size: 8.5,
    font: fontBold,
    color: COLOR_CHARCOAL,
  });
  drawRightText(cursor.page, '52 S 850 W, Suite 202A, Hurricane, UT 84737', rightX, {
    y: headerTopY - 22,
    size: 8.5,
    font: fontRegular,
    color: COLOR_STONE,
  });
  drawRightText(cursor.page, 'Phone: 435-635-2944', rightX, {
    y: headerTopY - 34,
    size: 8.5,
    font: fontRegular,
    color: COLOR_STONE,
  });

  // Thin ink rule under the header
  const headerRuleY = headerTopY - logoDims.height - 32;
  cursor.page.drawLine({
    start: { x: marginX, y: headerRuleY },
    end: { x: rightX, y: headerRuleY },
    thickness: 1,
    color: COLOR_INK,
  });

  cursor.y = headerRuleY - 10;

  // Metadata block + PO Kind badge
  const metaBoxHeight = 52;
  cursor.page.drawRectangle({
    x: marginX,
    y: cursor.y - metaBoxHeight,
    width: cw,
    height: metaBoxHeight,
    color: COLOR_MIST,
    borderColor: COLOR_RULE,
    borderWidth: 0.75,
  });

  const col1X = marginX + 10;
  const col2X = marginX + 130;
  const col3X = marginX + 250;
  const col4X = marginX + 395;

  drawSafeText(cursor.page, 'Date Created', {
    x: col1X,
    y: cursor.y - 14,
    size: 7.5,
    font: fontBold,
    color: COLOR_STONE,
  });
  drawSafeText(cursor.page, formatDateShort(data.issuedAt), {
    x: col1X,
    y: cursor.y - 27,
    size: 9.5,
    font: fontBold,
    color: COLOR_INK,
  });

  drawSafeText(cursor.page, 'Date Released', {
    x: col2X,
    y: cursor.y - 14,
    size: 7.5,
    font: fontBold,
    color: COLOR_STONE,
  });
  drawSafeText(cursor.page, formatDateShort(data.issuedAt), {
    x: col2X,
    y: cursor.y - 27,
    size: 9.5,
    font: fontBold,
    color: COLOR_INK,
  });

  drawSafeText(cursor.page, 'Purchase Order #', {
    x: col3X,
    y: cursor.y - 14,
    size: 7.5,
    font: fontBold,
    color: COLOR_STONE,
  });
  drawSafeText(cursor.page, data.poNumber, {
    x: col3X,
    y: cursor.y - 27,
    size: 11,
    font: fontBold,
    color: COLOR_INK,
  });

  // Badge on right side of metadata box
  let badgeLabel = 'CONTRACT PO';
  let badgeBg = COLOR_NIGHT;
  let badgeFg = COLOR_WHITE;
  let badgeBorder = COLOR_NIGHT;
  if (data.poKind === 'selection_release') {
    badgeLabel = 'SELECTION RELEASE ($0.00)';
    badgeBg = COLOR_AMBER_LIGHT;
    badgeFg = COLOR_AMBER_INK;
    badgeBorder = COLOR_AMBER;
  } else if (data.poKind === 'change_order') {
    badgeLabel = 'CHANGE ORDER';
    badgeBg = COLOR_BLUE_BG;
    badgeFg = COLOR_BLUE_TEXT;
    badgeBorder = COLOR_RULE;
  }

  const badgeTextW = safeWidth(fontBold, badgeLabel, 7.5);
  const badgeW = Math.max(88, badgeTextW + 14);
  cursor.page.drawRectangle({
    x: rightX - 10 - badgeW,
    y: cursor.y - 27,
    width: badgeW,
    height: 17,
    color: badgeBg,
    borderColor: badgeBorder,
    borderWidth: 0.5,
  });
  drawCenteredText(cursor.page, badgeLabel, rightX - 10 - badgeW / 2, {
    y: cursor.y - 21.5,
    size: 7.5,
    font: fontBold,
    color: badgeFg,
  });

  // Secondary metadata row
  const secondaryParts = [
    `Plan Rev: ${data.planRevision}`,
    `Terms: ${data.masterAgreementRef ?? 'Supplier Terms'}`,
  ];
  if (data.parentPoNumber) secondaryParts.push(`Parent PO: ${data.parentPoNumber}`);
  if (data.quoteReference) secondaryParts.push(`Quote: ${data.quoteReference}`);
  const costCodeText = sanitizeWinAnsiSingleLine(`Cost Code: ${data.costCode} - ${data.costCodeName}`);
  const costCodeWidth = costCodeText ? fontBold.widthOfTextAtSize(costCodeText, 8) : 0;
  const costCodeX = rightX - 10 - costCodeWidth;
  const maxSecondaryWidth = Math.max(0, costCodeX - 14 - col1X);
  const secondaryText = truncateToWidth(secondaryParts.join('  |  '), fontRegular, 8, maxSecondaryWidth);
  drawSafeText(cursor.page, secondaryText, {
    x: col1X,
    y: cursor.y - 44,
    size: 8,
    font: fontRegular,
    color: COLOR_CHARCOAL,
  });
  drawSafeText(cursor.page, costCodeText, {
    x: costCodeX,
    y: cursor.y - 44,
    size: 8,
    font: fontBold,
    color: COLOR_CHARCOAL,
  });

  cursor.y -= metaBoxHeight + 10;

  // Horizontal divider
  cursor.page.drawLine({
    start: { x: marginX, y: cursor.y },
    end: { x: rightX, y: cursor.y },
    thickness: 1.2,
    color: COLOR_INK,
  });
  cursor.y -= 14;

  // Two-column SUB/VENDOR and Job block
  const halfW = (cw - 16) / 2;
  const leftColX = marginX;
  const rightColX = marginX + halfW + 16;

  const vendorLines: Array<{ text: string; bold?: boolean }> = [
    { text: data.vendorName, bold: true },
  ];
  if (data.vendorAddress) {
    for (const l of wrapText(data.vendorAddress, fontRegular, 8.5, halfW)) {
      vendorLines.push({ text: l });
    }
  }
  if (data.vendorPhone) {
    vendorLines.push({ text: `Phone: ${data.vendorPhone}` });
  }
  if (data.vendorContactName || data.vendorContactEmail) {
    const contact = [data.vendorContactName, data.vendorContactEmail].filter(Boolean).join(' - ');
    for (const l of wrapText(`Contact: ${contact}`, fontRegular, 8.5, halfW)) {
      vendorLines.push({ text: l });
    }
  }

  const jobLines: Array<{ text: string; bold?: boolean }> = [
    { text: `${data.homeCode} - ${data.subdivisionName} (Lot ${data.lot})`, bold: true },
  ];
  for (const l of wrapText(data.address, fontRegular, 8.5, halfW)) {
    jobLines.push({ text: l });
  }
  const planDesc = `Plan: ${data.planName}${data.modelName ? ` / ${data.modelName}` : ''}${
    data.elevation ? ` (${data.elevation})` : ''
  }`;
  for (const l of wrapText(planDesc, fontRegular, 8.5, halfW)) {
    jobLines.push({ text: l });
  }
  if (data.parcelNumber) {
    jobLines.push({ text: `Parcel: ${data.parcelNumber}` });
  }

  drawSafeText(cursor.page, 'SUB / VENDOR', {
    x: leftColX,
    y: cursor.y,
    size: 8,
    font: fontBold,
    color: COLOR_AMBER_INK,
  });
  drawSafeText(cursor.page, 'JOB', {
    x: rightColX,
    y: cursor.y,
    size: 8,
    font: fontBold,
    color: COLOR_AMBER_INK,
  });

  cursor.y -= 13;
  const startInfoY = cursor.y;

  vendorLines.forEach((line, i) => {
    drawSafeText(cursor.page, line.text, {
      x: leftColX,
      y: startInfoY - i * 11.5,
      size: 8.5,
      font: line.bold ? fontBold : fontRegular,
      color: line.bold ? COLOR_INK : COLOR_CHARCOAL,
    });
  });

  jobLines.forEach((line, i) => {
    drawSafeText(cursor.page, line.text, {
      x: rightColX,
      y: startInfoY - i * 11.5,
      size: 8.5,
      font: line.bold ? fontBold : fontRegular,
      color: line.bold ? COLOR_INK : COLOR_CHARCOAL,
    });
  });

  const infoRows = Math.max(vendorLines.length, jobLines.length);
  cursor.y = startInfoY - infoRows * 11.5 - 8;

  // Summary Grid: PO Title | Scheduled Completion | Total Price
  const summaryHeaderH = 18;
  const summaryValH = 22;
  const sumW1 = 290;
  const sumW2 = 135;
  const sumW3 = cw - sumW1 - sumW2;

  cursor.page.drawRectangle({
    x: marginX,
    y: cursor.y - summaryHeaderH,
    width: cw,
    height: summaryHeaderH,
    color: COLOR_NIGHT,
  });
  drawSafeText(cursor.page, 'PO Title', {
    x: marginX + 8,
    y: cursor.y - 12.5,
    size: 8,
    font: fontBold,
    color: COLOR_WHITE,
  });
  drawSafeText(cursor.page, 'Scheduled Completion', {
    x: marginX + sumW1 + 8,
    y: cursor.y - 12.5,
    size: 8,
    font: fontBold,
    color: COLOR_WHITE,
  });
  drawRightText(cursor.page, 'Total Price', rightX - 8, {
    y: cursor.y - 12.5,
    size: 8,
    font: fontBold,
    color: COLOR_WHITE,
  });

  cursor.y -= summaryHeaderH;
  cursor.page.drawRectangle({
    x: marginX,
    y: cursor.y - summaryValH,
    width: cw,
    height: summaryValH,
    color: COLOR_WHITE,
    borderColor: COLOR_RULE,
    borderWidth: 0.75,
  });
  cursor.page.drawLine({
    start: { x: marginX + sumW1, y: cursor.y },
    end: { x: marginX + sumW1, y: cursor.y - summaryValH },
    thickness: 0.5,
    color: COLOR_RULE,
  });
  cursor.page.drawLine({
    start: { x: marginX + sumW1 + sumW2, y: cursor.y },
    end: { x: marginX + sumW1 + sumW2, y: cursor.y - summaryValH },
    thickness: 0.5,
    color: COLOR_RULE,
  });

  const poTitleText = data.poTitle?.trim() || `${data.costCode} - ${data.costCodeName}`;
  const titleWrapped = wrapText(poTitleText, fontBold, 9, sumW1 - 14);
  drawSafeText(cursor.page, titleWrapped[0] ?? poTitleText, {
    x: marginX + 8,
    y: cursor.y - 14.5,
    size: 9,
    font: fontBold,
    color: COLOR_INK,
  });
  drawSafeText(cursor.page, formatDateShort(data.scheduledCompletion), {
    x: marginX + sumW1 + 8,
    y: cursor.y - 14.5,
    size: 9,
    font: fontRegular,
    color: COLOR_CHARCOAL,
  });
  drawRightText(
    cursor.page,
    formatCurrencyCents(data.poKind === 'selection_release' ? 0 : data.totalCents),
    rightX - 8,
    {
      y: cursor.y - 14.5,
      size: 10,
      font: fontBold,
      color: COLOR_INK,
    }
  );

  cursor.y -= summaryValH + 12;

  // Boxed Scope of Work Section (Finish Selections formatted `<value> : <category>` + scopeSummary)
  const scopeInnerW = cw - 16;
  const scopeEntries: Array<{ text: string; bold?: boolean }> = [];

  if (data.selections.length > 0) {
    scopeEntries.push({ text: 'Finish Selections:', bold: true });
    for (const sel of data.selections) {
      const selStr = `${sel.value} : ${sel.category}${sel.notes ? ` (${sel.notes})` : ''}`;
      const wrappedSel = wrapText(`* ${selStr}`, fontRegular, 8.5, scopeInnerW - 8);
      for (const l of wrappedSel) {
        scopeEntries.push({ text: l });
      }
    }
  }

  if (data.scopeSummary.trim()) {
    if (scopeEntries.length > 0) {
      scopeEntries.push({ text: '' });
    }
    const wrappedScope = wrapText(data.scopeSummary, fontRegular, 8.5, scopeInnerW);
    for (const l of wrappedScope) {
      scopeEntries.push({ text: l });
    }
  }

  if (scopeEntries.length === 0) {
    scopeEntries.push({ text: 'Per approved plans and specifications.' });
  }

  const drawScopeHeader = (page: PDFPage, yPos: number, isCont = false): number => {
    page.drawRectangle({
      x: marginX,
      y: yPos - 18,
      width: cw,
      height: 18,
      color: COLOR_MIST,
      borderColor: COLOR_RULE,
      borderWidth: 0.75,
    });
    drawSafeText(page, isCont ? 'Scope of Work (cont.)' : 'Scope of Work', {
      x: marginX + 8,
      y: yPos - 12.5,
      size: 8.5,
      font: fontBold,
      color: COLOR_INK,
    });
    return yPos - 18;
  };

  ensurePageSpace(cursor, 52);
  cursor.y = drawScopeHeader(cursor.page, cursor.y, false);

  const scopeLineH = 11.5;
  let idx = 0;
  while (idx < scopeEntries.length) {
    const availH = cursor.y - cursor.bottomMargin - 12;
    const maxLinesFit = Math.max(1, Math.floor(availH / scopeLineH));
    const slice = scopeEntries.slice(idx, idx + maxLinesFit);
    const boxH = slice.length * scopeLineH + 10;

    cursor.page.drawRectangle({
      x: marginX,
      y: cursor.y - boxH,
      width: cw,
      height: boxH,
      color: COLOR_WHITE,
      borderColor: COLOR_RULE,
      borderWidth: 0.75,
    });

    slice.forEach((entry, lineIdx) => {
      if (entry.text) {
        drawSafeText(cursor.page, entry.text, {
          x: marginX + 8,
          y: cursor.y - 12 - lineIdx * scopeLineH,
          size: 8.5,
          font: entry.bold ? fontBold : fontRegular,
          color: COLOR_CHARCOAL,
        });
      }
    });

    cursor.y -= boxH;
    idx += slice.length;

    if (idx < scopeEntries.length) {
      const nextPage = pdfDoc.addPage([LETTER_WIDTH, LETTER_HEIGHT]);
      cursor.pages.push(nextPage);
      cursor.page = nextPage;
      cursor.y = drawScopeHeader(nextPage, LETTER_HEIGHT - 42, true);
    }
  }

  cursor.y -= 12;

  // Line Items Table: Items | Cost Types | Description | Qty/Unit | Unit Cost | Price
  const effectiveLineItems =
    data.lineItems.length > 0
      ? data.lineItems.map((item) =>
          data.poKind === 'selection_release'
            ? { ...item, unitCostCents: 0, priceCents: 0 }
            : item
        )
      : [
          {
            costCode: data.costCode,
            costType: data.poType === 'supplier' ? 'Materials' : 'Subcontract',
            description: `${data.costCode} - ${data.costCodeName}`,
            quantity: 1,
            unit: 'LS',
            unitCostCents: data.poKind === 'selection_release' ? 0 : data.totalCents,
            priceCents: data.poKind === 'selection_release' ? 0 : data.totalCents,
          },
        ];

  const colWidths = {
    item: 46,
    costType: 74,
    desc: 214,
    qtyUnit: 68,
    unitCost: 68,
    price: 70, // total 540
  };
  const colXs = {
    item: marginX,
    costType: marginX + colWidths.item,
    desc: marginX + colWidths.item + colWidths.costType,
    qtyUnit: marginX + colWidths.item + colWidths.costType + colWidths.desc,
    unitCost: marginX + colWidths.item + colWidths.costType + colWidths.desc + colWidths.qtyUnit,
    price:
      marginX +
      colWidths.item +
      colWidths.costType +
      colWidths.desc +
      colWidths.qtyUnit +
      colWidths.unitCost,
  };

  const drawLineItemsHeader = (page: PDFPage, yPos: number): number => {
    const h = 19;
    page.drawRectangle({
      x: marginX,
      y: yPos - h,
      width: cw,
      height: h,
      color: COLOR_NIGHT,
    });
    const textY = yPos - 13;
    drawSafeText(page, 'Items', { x: colXs.item + 5, y: textY, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawSafeText(page, 'Cost Types', { x: colXs.costType + 5, y: textY, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawSafeText(page, 'Description', { x: colXs.desc + 5, y: textY, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawRightText(page, 'Qty / Unit', colXs.unitCost - 5, { y: textY, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawRightText(page, 'Unit Cost', colXs.price - 5, { y: textY, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawRightText(page, 'Price', rightX - 5, { y: textY, size: 7.5, font: fontBold, color: COLOR_WHITE });
    return yPos - h;
  };

  ensurePageSpace(cursor, 54);
  cursor.y = drawLineItemsHeader(cursor.page, cursor.y);

  effectiveLineItems.forEach((item, rowIdx) => {
    const descLines = wrapText(item.description, fontRegular, 8, colWidths.desc - 10);
    const lineCount = Math.max(1, descLines.length);
    const rowH = lineCount * 10.5 + 8;

    ensurePageSpace(cursor, rowH + 22, (nextPage) => drawLineItemsHeader(nextPage, LETTER_HEIGHT - 42));

    cursor.page.drawRectangle({
      x: marginX,
      y: cursor.y - rowH,
      width: cw,
      height: rowH,
      color: rowIdx % 2 === 1 ? COLOR_ZEBRA : COLOR_WHITE,
      borderColor: COLOR_RULE,
      borderWidth: 0.5,
    });

    const firstY = cursor.y - 12;
    drawSafeText(cursor.page, item.costCode, {
      x: colXs.item + 5,
      y: firstY,
      size: 8,
      font: fontBold,
      color: COLOR_INK,
    });
    drawSafeText(
      cursor.page,
      item.costType || (data.poType === 'supplier' ? 'Materials' : 'Subcontract'),
      {
        x: colXs.costType + 5,
        y: firstY,
        size: 8,
        font: fontRegular,
        color: COLOR_CHARCOAL,
      }
    );

    descLines.forEach((dl, di) => {
      drawSafeText(cursor.page, dl, {
        x: colXs.desc + 5,
        y: firstY - di * 10.5,
        size: 8,
        font: fontRegular,
        color: COLOR_CHARCOAL,
      });
    });

    drawRightText(cursor.page, `${formatQty(item.quantity)} ${item.unit}`, colXs.unitCost - 5, {
      y: firstY,
      size: 8,
      font: fontRegular,
      color: COLOR_CHARCOAL,
    });
    drawRightText(cursor.page, formatCurrencyCents(item.unitCostCents), colXs.price - 5, {
      y: firstY,
      size: 8,
      font: fontRegular,
      color: COLOR_CHARCOAL,
    });
    drawRightText(cursor.page, formatCurrencyCents(item.priceCents), rightX - 5, {
      y: firstY,
      size: 8,
      font: fontBold,
      color: COLOR_INK,
    });

    cursor.y -= rowH;
  });

  // Subtotal / Total Row
  const totalRowH = 22;
  ensurePageSpace(cursor, totalRowH + 10);
  cursor.page.drawRectangle({
    x: marginX,
    y: cursor.y - totalRowH,
    width: cw,
    height: totalRowH,
    color: COLOR_MIST,
    borderColor: COLOR_INK,
    borderWidth: 0.75,
  });
  drawRightText(cursor.page, 'PO Total:', colXs.price - 8, {
    y: cursor.y - 14.5,
    size: 9,
    font: fontBold,
    color: COLOR_INK,
  });
  drawRightText(
    cursor.page,
    formatCurrencyCents(data.poKind === 'selection_release' ? 0 : data.totalCents),
    rightX - 5,
    {
      y: cursor.y - 14.5,
      size: 9.5,
      font: fontBold,
      color: COLOR_INK,
    }
  );
  cursor.y -= totalRowH + 14;

  // Binding Clause + Approvals Block
  const clauseText =
    'A signature of approval or electronic acceptance is required before purchase order is effective. This purchase order then becomes part of the existing contract and is binding.';
  const clauseLines = wrapText(clauseText, fontRegular, 8, cw - 12);
  const clauseH = clauseLines.length * 10.5 + 10;
  const approvalsH = 66;

  ensurePageSpace(cursor, clauseH + approvalsH + 16);

  cursor.page.drawRectangle({
    x: marginX,
    y: cursor.y - clauseH,
    width: cw,
    height: clauseH,
    color: COLOR_AMBER_LIGHT,
    borderColor: COLOR_AMBER,
    borderWidth: 0.6,
  });
  clauseLines.forEach((line, i) => {
    drawSafeText(cursor.page, line, {
      x: marginX + 6,
      y: cursor.y - 12 - i * 10.5,
      size: 8,
      font: fontRegular,
      color: COLOR_INK,
    });
  });
  cursor.y -= clauseH + 10;

  // Approvals Header + Boxes
  drawSafeText(cursor.page, 'APPROVALS & ELECTRONIC SIGNATURES', {
    x: marginX,
    y: cursor.y,
    size: 8,
    font: fontBold,
    color: COLOR_INK,
  });
  cursor.y -= 8;

  const boxW = (cw - 12) / 2;
  const boxH = 54;

  // Subcontractor Approval Box
  cursor.page.drawRectangle({
    x: marginX,
    y: cursor.y - boxH,
    width: boxW,
    height: boxH,
    color: COLOR_WHITE,
    borderColor: COLOR_RULE,
    borderWidth: 0.75,
  });
  drawSafeText(cursor.page, 'Subcontractor / Vendor Acceptance', {
    x: marginX + 8,
    y: cursor.y - 13,
    size: 7.5,
    font: fontBold,
    color: COLOR_STONE,
  });
  drawSafeText(cursor.page, data.vendorName, {
    x: marginX + 8,
    y: cursor.y - 26,
    size: 8.5,
    font: fontBold,
    color: COLOR_INK,
  });
  drawSafeText(
    cursor.page,
    data.subSignedAt
      ? `E-Signed: ${formatDateTime(data.subSignedAt)}`
      : 'Status: Pending Subcontractor Signature',
    {
      x: marginX + 8,
      y: cursor.y - 42,
      size: 8,
      font: data.subSignedAt ? fontBold : fontRegular,
      color: data.subSignedAt ? COLOR_GREEN : COLOR_AMBER_INK,
    }
  );

  // Interstate Approver Box
  const appBoxX = marginX + boxW + 12;
  cursor.page.drawRectangle({
    x: appBoxX,
    y: cursor.y - boxH,
    width: boxW,
    height: boxH,
    color: COLOR_WHITE,
    borderColor: COLOR_RULE,
    borderWidth: 0.75,
  });
  drawSafeText(cursor.page, 'Interstate Homes Approver', {
    x: appBoxX + 8,
    y: cursor.y - 13,
    size: 7.5,
    font: fontBold,
    color: COLOR_STONE,
  });
  drawSafeText(cursor.page, data.approverName || 'Authorized Approver', {
    x: appBoxX + 8,
    y: cursor.y - 26,
    size: 8.5,
    font: fontBold,
    color: COLOR_INK,
  });
  drawSafeText(
    cursor.page,
    data.approverSignedAt
      ? `E-Signed: ${formatDateTime(data.approverSignedAt)}`
      : 'Status: Pending Approver Signature',
    {
      x: appBoxX + 8,
      y: cursor.y - 42,
      size: 8,
      font: data.approverSignedAt ? fontBold : fontRegular,
      color: data.approverSignedAt ? COLOR_GREEN : COLOR_AMBER_INK,
    }
  );

  drawPageFooters(cursor.pages, fontRegular, `Interstate Homes · myinterstatehome.com · PO ${data.poNumber}`, marginX);
  return pdfDoc.save();
}

function formatMetricNumber(value: number | null | undefined, suffix = ''): string {
  if (value === null || value === undefined) return '-';
  const formatted = Number.isInteger(value)
    ? value.toLocaleString('en-US')
    : value.toLocaleString('en-US', { maximumFractionDigits: 2 });
  return suffix ? `${formatted} ${suffix}` : formatted;
}

export async function generateBudgetSheetPdf(data: BudgetSheetPdfData): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const logoImage = await pdfDoc.embedPng(loadInterstateLockupBlackPng());
  const logoDims = logoImage.scaleToFit(118, 34);

  const marginX = 36;
  const cursor = createPageCursor(pdfDoc, marginX, 44);
  const rightX = LETTER_WIDTH - marginX;
  const cw = cursor.contentWidth; // 540
  const centerX = LETTER_WIDTH / 2;
  const headerTopY = LETTER_HEIGHT - 30;

  // Top-left: Official Interstate Homes PNG lockup + amber bar
  cursor.page.drawImage(logoImage, {
    x: marginX,
    y: headerTopY - logoDims.height,
    width: logoDims.width,
    height: logoDims.height,
  });
  cursor.page.drawRectangle({
    x: marginX,
    y: headerTopY - logoDims.height - 6.5,
    width: 46,
    height: 3.5,
    color: COLOR_AMBER,
  });

  // Top-right: Estimate metadata + Hurricane office
  drawRightText(
    cursor.page,
    `Estimate v${data.estimateVersion} · Stage: ${data.stage.replaceAll('_', ' ')} · Generated: ${formatDateShort(data.generatedAt)}`,
    rightX,
    {
      y: headerTopY - 11,
      size: 8,
      font: fontRegular,
      color: COLOR_STONE,
    }
  );
  drawRightText(
    cursor.page,
    '52 S 850 W, Suite 202A, Hurricane, UT 84737 · Phone: 435-635-2944',
    rightX,
    {
      y: headerTopY - 22,
      size: 7.5,
      font: fontRegular,
      color: COLOR_STONE,
    }
  );

  // Thin ink rule under the header
  const headerRuleY = headerTopY - logoDims.height - 13;
  cursor.page.drawLine({
    start: { x: marginX, y: headerRuleY },
    end: { x: rightX, y: headerRuleY },
    thickness: 1,
    color: COLOR_INK,
  });

  cursor.y = headerRuleY - 15;

  // Centered title: `<subdivisionName> <lot> <planName>`
  const mainTitle = `${data.subdivisionName} ${data.lot} ${data.planName}`;
  drawCenteredText(cursor.page, mainTitle, centerX, {
    y: cursor.y,
    size: 13.5,
    font: fontBold,
    color: COLOR_INK,
  });
  cursor.y -= 13;

  const subTitleParts = [data.homeCode, data.address];
  if (data.parcelNumber) subTitleParts.push(`Parcel ${data.parcelNumber}`);
  if (data.zoning) subTitleParts.push(`Zoning ${data.zoning}`);
  drawCenteredText(cursor.page, subTitleParts.join('  |  '), centerX, {
    y: cursor.y,
    size: 8,
    font: fontRegular,
    color: COLOR_STONE,
  });
  cursor.y -= 14;

  // 2-pair yellow/gray Takeoff KPIs Header Grid
  const m = data.takeoffMetrics;
  const kpiEntries: Array<{ label: string; value: string }> = [
    { label: 'Model', value: data.modelName?.trim() || data.planName },
    { label: 'Finished Sq Ft', value: formatMetricNumber(data.finishedSqFt, 'sq ft') },
    { label: 'Garage Sq Ft', value: formatMetricNumber(data.garageSqFt, 'sq ft') },
  ];

  // Include Lot Price ONLY when data.lotPriceCents != null (enforces PM redaction)
  if (data.lotPriceCents !== null && data.lotPriceCents !== undefined) {
    kpiEntries.push({ label: 'Lot Price', value: formatCurrencyCents(data.lotPriceCents) });
  }

  if (data.porchSqFt != null || data.rearPorchSqFt != null) {
    kpiEntries.push({
      label: 'Porch / Rear Porch',
      value: `${data.porchSqFt ?? 0} / ${data.rearPorchSqFt ?? 0} sq ft`,
    });
  }
  if (data.lotAreaSqFt != null) {
    kpiEntries.push({ label: 'Lot Area', value: formatMetricNumber(data.lotAreaSqFt, 'sq ft') });
  }

  // 13 LK 25 takeoff metrics
  kpiEntries.push(
    { label: 'Plumbing Fixtures', value: formatMetricNumber(m?.plumbingFixtures) },
    { label: 'Carpet Sq Ft', value: formatMetricNumber(m?.carpetSqFt, 'sq ft') },
    { label: 'LVP Sq Ft', value: formatMetricNumber(m?.lvpSqFt, 'sq ft') },
    { label: 'Floor Tile Sq Ft', value: formatMetricNumber(m?.floorTileSqFt, 'sq ft') },
    { label: 'Kitchen Ctop Sq Ft', value: formatMetricNumber(m?.kitchenCtopSqFt, 'sq ft') },
    { label: 'Kitchen Splash Sq Ft', value: formatMetricNumber(m?.kitchenSplashSqFt, 'sq ft') },
    { label: 'Bath Ctop Sq Ft', value: formatMetricNumber(m?.bathCtopSqFt, 'sq ft') },
    { label: 'Bath Splash Sq Ft', value: formatMetricNumber(m?.bathSplashSqFt, 'sq ft') },
    { label: 'Concrete Flatwork', value: formatMetricNumber(m?.concreteFlatworkSqFt, 'sq ft') },
    { label: 'Wall Tile LF', value: formatMetricNumber(m?.wallTileLf, 'LF') },
    { label: 'Exterior Stone Sq Ft', value: formatMetricNumber(m?.exteriorStoneSqFt, 'sq ft') },
    { label: 'Exterior LF', value: formatMetricNumber(m?.exteriorLf, 'LF') },
    { label: 'Cabinet Count', value: formatMetricNumber(m?.cabinetCount) }
  );

  const kpiRowH = 15;
  const labelW = 122;
  const valW = 148; // (122 + 148) * 2 = 540

  for (let i = 0; i < kpiEntries.length; i += 2) {
    const leftPair = kpiEntries[i]!;
    const rightPair = kpiEntries[i + 1];

    // Left pair: yellow label + mist value
    cursor.page.drawRectangle({
      x: marginX,
      y: cursor.y - kpiRowH,
      width: labelW,
      height: kpiRowH,
      color: COLOR_AMBER_LIGHT,
      borderColor: COLOR_RULE,
      borderWidth: 0.5,
    });
    cursor.page.drawRectangle({
      x: marginX + labelW,
      y: cursor.y - kpiRowH,
      width: valW,
      height: kpiRowH,
      color: COLOR_MIST,
      borderColor: COLOR_RULE,
      borderWidth: 0.5,
    });
    drawSafeText(cursor.page, leftPair.label, {
      x: marginX + 5,
      y: cursor.y - 10.5,
      size: 7.5,
      font: fontBold,
      color: COLOR_INK,
    });
    drawRightText(cursor.page, leftPair.value, marginX + labelW + valW - 6, {
      y: cursor.y - 10.5,
      size: 7.5,
      font: fontRegular,
      color: COLOR_CHARCOAL,
    });

    // Right pair: yellow label + mist value (or blank cells if odd count)
    const pair2X = marginX + labelW + valW;
    cursor.page.drawRectangle({
      x: pair2X,
      y: cursor.y - kpiRowH,
      width: labelW,
      height: kpiRowH,
      color: rightPair ? COLOR_AMBER_LIGHT : COLOR_MIST,
      borderColor: COLOR_RULE,
      borderWidth: 0.5,
    });
    cursor.page.drawRectangle({
      x: pair2X + labelW,
      y: cursor.y - kpiRowH,
      width: valW,
      height: kpiRowH,
      color: COLOR_MIST,
      borderColor: COLOR_RULE,
      borderWidth: 0.5,
    });
    if (rightPair) {
      drawSafeText(cursor.page, rightPair.label, {
        x: pair2X + 5,
        y: cursor.y - 10.5,
        size: 7.5,
        font: fontBold,
        color: COLOR_INK,
      });
      drawRightText(cursor.page, rightPair.value, rightX - 6, {
        y: cursor.y - 10.5,
        size: 7.5,
        font: fontRegular,
        color: COLOR_CHARCOAL,
      });
    }

    cursor.y -= kpiRowH;
  }

  cursor.y -= 12;

  // Budget Table Columns: COST CODE | Estimated Final Cost | Base Budget | Base Bills/POs | Variance
  const colW = {
    costCode: 212,
    estFinal: 84,
    baseBudget: 82,
    billsPos: 84,
    variance: 78, // total 540
  };
  const colX = {
    costCode: marginX,
    estFinal: marginX + colW.costCode,
    baseBudget: marginX + colW.costCode + colW.estFinal,
    billsPos: marginX + colW.costCode + colW.estFinal + colW.baseBudget,
    variance: marginX + colW.costCode + colW.estFinal + colW.baseBudget + colW.billsPos,
  };

  const drawBudgetTableHeader = (page: PDFPage, yPos: number, isContPage: boolean): number => {
    let curY = yPos;
    if (isContPage) {
      drawSafeText(page, `${mainTitle} (${data.homeCode}) - Budget Sheet (cont.)`, {
        x: marginX,
        y: curY,
        size: 9,
        font: fontBold,
        color: COLOR_INK,
      });
      curY -= 14;
    }

    const headerH = 20;
    page.drawRectangle({
      x: marginX,
      y: curY - headerH,
      width: cw,
      height: headerH,
      color: COLOR_NIGHT,
    });
    const ty = curY - 13;
    drawSafeText(page, 'COST CODE', { x: colX.costCode + 6, y: ty, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawRightText(page, 'Estimated Final Cost', colX.baseBudget - 5, { y: ty, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawRightText(page, 'Base Budget', colX.billsPos - 5, { y: ty, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawRightText(page, 'Base Bills/POs', colX.variance - 5, { y: ty, size: 7.5, font: fontBold, color: COLOR_WHITE });
    drawRightText(page, 'Variance', rightX - 6, { y: ty, size: 7.5, font: fontBold, color: COLOR_WHITE });
    return curY - headerH;
  };

  cursor.y = drawBudgetTableHeader(cursor.page, cursor.y, false);

  data.lines.forEach((line, rowIdx) => {
    const labelText = `${line.costCode}  ${line.costCodeName}`;
    const wrappedLabel = wrapText(labelText, fontRegular, 7.8, colW.costCode - 10);
    const rowH = Math.max(1, wrappedLabel.length) * 10 + 6;

    ensurePageSpace(cursor, rowH + 22, (nextPage) =>
      drawBudgetTableHeader(nextPage, LETTER_HEIGHT - 38, true)
    );

    cursor.page.drawRectangle({
      x: marginX,
      y: cursor.y - rowH,
      width: cw,
      height: rowH,
      color: rowIdx % 2 === 1 ? COLOR_ZEBRA : COLOR_WHITE,
      borderColor: COLOR_RULE,
      borderWidth: 0.4,
    });

    const fy = cursor.y - 11;
    wrappedLabel.forEach((lbl, li) => {
      drawSafeText(cursor.page, lbl, {
        x: colX.costCode + 6,
        y: fy - li * 10,
        size: 7.8,
        font: fontRegular,
        color: COLOR_CHARCOAL,
      });
    });

    drawRightText(cursor.page, formatCurrencyCents(line.estimatedFinalCents), colX.baseBudget - 5, {
      y: fy,
      size: 7.8,
      font: fontRegular,
      color: COLOR_CHARCOAL,
    });
    drawRightText(cursor.page, formatCurrencyCents(line.baseBudgetCents), colX.billsPos - 5, {
      y: fy,
      size: 7.8,
      font: fontRegular,
      color: COLOR_CHARCOAL,
    });
    drawRightText(cursor.page, formatCurrencyCents(line.billsAndPosCents), colX.variance - 5, {
      y: fy,
      size: 7.8,
      font: fontRegular,
      color: COLOR_CHARCOAL,
    });

    const varianceColor =
      line.varianceVsBaseCents > 0
        ? COLOR_RED
        : line.varianceVsBaseCents < 0
          ? COLOR_GREEN
          : COLOR_CHARCOAL;
    drawRightText(cursor.page, formatCurrencyCents(line.varianceVsBaseCents), rightX - 6, {
      y: fy,
      size: 7.8,
      font: line.varianceVsBaseCents !== 0 ? fontBold : fontRegular,
      color: varianceColor,
    });

    cursor.y -= rowH;
  });

  // Bold Total Row
  const totalRowH = 22;
  ensurePageSpace(cursor, totalRowH + 20, (nextPage) =>
    drawBudgetTableHeader(nextPage, LETTER_HEIGHT - 38, true)
  );
  cursor.page.drawRectangle({
    x: marginX,
    y: cursor.y - totalRowH,
    width: cw,
    height: totalRowH,
    color: COLOR_AMBER_LIGHT,
    borderColor: COLOR_INK,
    borderWidth: 0.85,
  });

  const totY = cursor.y - 14;
  drawSafeText(cursor.page, 'Total', {
    x: colX.costCode + 6,
    y: totY,
    size: 8.5,
    font: fontBold,
    color: COLOR_INK,
  });
  drawRightText(cursor.page, formatCurrencyCents(data.totalEstimatedFinalCents), colX.baseBudget - 5, {
    y: totY,
    size: 8.5,
    font: fontBold,
    color: COLOR_INK,
  });
  drawRightText(cursor.page, formatCurrencyCents(data.totalBaseBudgetCents), colX.billsPos - 5, {
    y: totY,
    size: 8.5,
    font: fontBold,
    color: COLOR_INK,
  });
  drawRightText(cursor.page, formatCurrencyCents(data.totalBillsAndPosCents), colX.variance - 5, {
    y: totY,
    size: 8.5,
    font: fontBold,
    color: COLOR_INK,
  });
  const totalVarColor =
    data.totalVarianceVsBaseCents > 0
      ? COLOR_RED
      : data.totalVarianceVsBaseCents < 0
        ? COLOR_GREEN
        : COLOR_INK;
  drawRightText(cursor.page, formatCurrencyCents(data.totalVarianceVsBaseCents), rightX - 6, {
    y: totY,
    size: 8.5,
    font: fontBold,
    color: totalVarColor,
  });

  cursor.y -= totalRowH + 10;

  // Approval status note below table
  const approvalNote = data.canApprove
    ? 'Live Budget Approval Status: Ready for Approval (all priced non-fixed lines have signed POs).'
    : `Live Budget Approval Status: ${data.blockingCostCodes.length} cost code(s) awaiting signed PO before live budget approval.`;
  drawSafeText(cursor.page, approvalNote, {
    x: marginX,
    y: cursor.y,
    size: 7.5,
    font: fontRegular,
    color: data.canApprove ? COLOR_GREEN : COLOR_STONE,
  });

  drawPageFooters(cursor.pages, fontRegular, `Interstate Homes · myinterstatehome.com · ${data.homeCode} Budget Sheet`, marginX);
  return pdfDoc.save();
}
