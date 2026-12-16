import { isDatabaseConfigured, isDemoMode } from '../db/client.js';
import { getDb } from '../db/client.js';
import { emailLogs } from '../db/schema/index.js';

export interface BrandedEmailParams {
  title: string;
  eyebrow?: string;
  bodyHtml: string;
  footerNote?: string;
}

function escapeEmailText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Wraps an email HTML body in the official Interstate Homes branded shell.
 */
export function wrapBrandedEmailHtml(params: BrandedEmailParams): string {
  const eyebrow = params.eyebrow?.trim();
  const footerNote = params.footerNote?.trim();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeEmailText(params.title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F4F1;color:#111111;font-family:'Nunito Sans',Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F4F4F1;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;width:100%;background-color:#FFFFFF;border:1px solid #E3E3DE;">
          <tr>
            <td style="background-color:#0E1320;padding:20px 28px;">
              <div style="font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:15px;font-weight:800;letter-spacing:0.06em;color:#FFFFFF;text-transform:uppercase;">
                Interstate Homes
              </div>
              <div style="width:46px;height:4px;background-color:#FCAE1A;margin-top:10px;line-height:4px;font-size:0;">&nbsp;</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 22px 28px;">
              ${
                eyebrow
                  ? `<div style="font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;letter-spacing:0.16em;text-transform:uppercase;color:#8A5A00;margin-bottom:8px;">${escapeEmailText(eyebrow)}</div>`
                  : ''
              }
              <h1 style="margin:0 0 14px 0;font-family:Montserrat,Arial,Helvetica,sans-serif;font-size:22px;line-height:1.25;font-weight:800;letter-spacing:-0.02em;color:#111111;">
                ${escapeEmailText(params.title)}
              </h1>
              <div style="width:46px;height:4px;background-color:#FCAE1A;margin-bottom:18px;line-height:4px;font-size:0;">&nbsp;</div>
              <div style="font-family:'Nunito Sans',Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#3B3B38;">
                ${params.bodyHtml}
              </div>
            </td>
          </tr>
          <tr>
            <td style="background-color:#F4F4F1;border-top:1px solid #E3E3DE;padding:18px 28px;">
              ${
                footerNote
                  ? `<p style="margin:0 0 8px 0;font-size:12px;line-height:1.5;color:#5F5F5A;">${escapeEmailText(footerNote)}</p>`
                  : ''
              }
              <p style="margin:0;font-size:12px;line-height:1.5;color:#5F5F5A;">
                Interstate Homes &middot; 52 S 850 W, Suite 202A, Hurricane, UT 84737 &middot; 435-635-2944 &middot; myinterstatehome.com
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export interface OutboundEmailInput {
  to: string;
  subject: string;
  templateName: string;
  html: string;
  triggeredByUserId: string; // Required per Rule 13: nothing emailed without user action
  relatedEntityType?: string;
  relatedEntityId?: string;
}

export async function sendAndLogEmail(input: OutboundEmailInput): Promise<{ messageId: string }> {
  const from = process.env.EMAIL_FROM ?? 'estimating@interstatehomes.com';
  const provider = process.env.EMAIL_PROVIDER ?? 'console';
  let providerMessageId = `local-${Date.now()}`;

  if (provider === 'resend' && process.env.RESEND_API_KEY) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [input.to],
        subject: input.subject,
        html: input.html,
      }),
    });
    if (!res.ok) {
      throw new Error(`Resend delivery failed (${res.status})`);
    }
    const json = (await res.json()) as { id?: string };
    providerMessageId = json.id ?? providerMessageId;
  }

  if (!isDemoMode() && isDatabaseConfigured()) {
    const db = getDb();
    await db.insert(emailLogs).values({
      recipientEmail: input.to,
      subject: input.subject,
      templateName: input.templateName,
      relatedEntityType: input.relatedEntityType ?? null,
      relatedEntityId: input.relatedEntityId ?? null,
      triggeredByUserId: input.triggeredByUserId,
      status: 'sent',
      providerMessageId,
    });
  }

  return { messageId: providerMessageId };
}
