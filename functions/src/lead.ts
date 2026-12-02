// Website lead intake: realtor referral, vendor application, and cost-segregation
// inquiry forms all POST here. Each lead is (best-effort) pushed into the
// HighLevel CRM as a tagged contact + note — and, for cost-seg, an opportunity in
// a named pipeline — and a notification email is sent so nothing gets forgotten.
import type { GhlConfig } from './ghl.js';
import { upsertContact, websiteMessageField, addNote, findPipeline, createOpportunity, smsConsentTags, smsConsentNote } from './ghl.js';
import type { SmsConsentInput } from './ghl.js';
import { emailShell, escHtml } from './email.js';

export type LeadType = 'referral' | 'vendor' | 'costseg' | 'contact' | 'owner';

interface LeadMeta {
  label: string;      // human label for subject/email
  source: string;     // GHL contact source
  tags: string[];     // GHL contact tags
  notify: string;     // internal recipient for the notification email
  pipeline?: string;  // if set, create an opportunity in this (by-name) pipeline
  message?: string;   // form field holding the visitor's message: required, and shown first in the email
}

// Recipients are fixed server-side so the public endpoint can't be used to email
// arbitrary addresses.
const LEADS: Record<LeadType, LeadMeta> = {
  referral: { label: 'Realtor referral', source: 'Realtor Referral Program', tags: ['Website Lead', 'Realtor Referral'], notify: 'sales@cardorentals.com', message: 'Notes' },
  vendor:   { label: 'Vendor application', source: 'Vendor Application', tags: ['Website Lead', 'Vendor'], notify: 'sales@cardorentals.com', message: 'About' },
  owner:    { label: 'Owner estimate request', source: 'Case Study Page', tags: ['Website Lead', 'Owner Lead', 'Case Study'], notify: 'sales@cardorentals.com', message: 'message' },
  contact:  { label: 'Website contact message', source: 'Contact Page', tags: ['Website Lead', 'Contact Form'], notify: 'service@cardorentals.com', message: 'Message' },
  costseg:  { label: 'Cost segregation inquiry', source: 'Cost Segregation', tags: ['Website Lead', 'Cost Segregation'], notify: 'sales@cardorentals.com', pipeline: 'Cost Segregation', message: 'Notes' },
};

export interface LeadInput {
  type?: string;
  name?: string; email?: string; phone?: string;
  fields?: Record<string, string>;
  sms?: SmsConsentInput;
}

function splitName(name: string): { firstName: string; lastName: string } {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean);
  return { firstName: parts.shift() || '', lastName: parts.join(' ') };
}

function fieldsHtml(fields: Record<string, string>): string {
  const rows = Object.entries(fields)
    .filter(([, v]) => v && String(v).trim())
    .map(([k, v]) => `<tr><td style="padding:5px 14px 5px 0;color:#6B6D78;vertical-align:top;white-space:nowrap;">${escHtml(k)}</td><td style="padding:5px 0;color:#0E1528;">${escHtml(String(v))}</td></tr>`)
    .join('');
  return `<table style="border-collapse:collapse;font-size:14px;line-height:1.5;">${rows}</table>`;
}

function messageHtml(message: string): string {
  return `<p style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#6B6D78;margin:0 0 6px;">Message</p>
    <div style="font-size:15px;line-height:1.55;color:#0E1528;white-space:pre-wrap;background:#F6F4EF;border-radius:8px;padding:12px 14px;margin:0 0 20px;">${escHtml(message)}</div>`;
}

type SendEmail = (to: string[], subject: string, html: string) => Promise<boolean>;

export async function handleLead(cfg: GhlConfig, sendEmail: SendEmail, input: LeadInput): Promise<{ ok: boolean; emailed: boolean; crm: boolean }> {
  const meta = LEADS[(input.type || '') as LeadType];
  if (!meta) throw new Error('Unknown lead type');

  const fields = input.fields || {};
  const name = (input.name || '').trim();
  const email = (input.email || '').trim();
  const phone = (input.phone || '').trim();
  if (!name && !email && !phone) throw new Error('A name, email, or phone is required');
  const message = meta.message ? String(fields[meta.message] || '').trim() : '';
  if (meta.message && !message) throw new Error('A message is required');
  const { firstName, lastName } = splitName(name);

  const noteText = `${meta.label} — submitted via cardorentals.com\n\n` +
    Object.entries(fields).filter(([, v]) => v && String(v).trim()).map(([k, v]) => `${k}: ${v}`).join('\n');

  // CRM push — best-effort; a CRM failure must never block the notification email.
  let crm = false;
  if (cfg.token() && cfg.locationId()) {
    try {
      const tags = [...meta.tags, ...smsConsentTags(input.sms)];
      // Message also goes on the contact itself so HighLevel notification emails can show it.
      const msgFieldId = message ? await websiteMessageField(cfg).catch((e) => { console.error('message field lookup failed', e); return null; }) : null;
      const customFields = msgFieldId ? [{ id: msgFieldId, field_value: message }] : undefined;
      const contactId = await upsertContact(cfg, { firstName, lastName, email, phone, source: meta.source, tags, customFields });
      await addNote(cfg, contactId, noteText).catch((e) => console.error('lead note failed', e));
      const consentNote = smsConsentNote(input.sms, phone);
      if (consentNote) await addNote(cfg, contactId, consentNote).catch((e) => console.error('consent note failed', e));
      if (meta.pipeline) {
        const pipe = await findPipeline(cfg, meta.pipeline).catch((e) => { console.error('pipeline lookup failed', e); return null; });
        if (pipe) {
          await createOpportunity(cfg, { ...pipe, contactId, name: name || email || meta.label }).catch((e) => console.error('opportunity failed', e));
        } else {
          console.warn(`Pipeline "${meta.pipeline}" not found in HighLevel — opportunity skipped.`);
        }
      }
      crm = true;
    } catch (e) {
      console.error('lead CRM failed', e);
    }
  }

  // Notification email (Resend) — the safety net so no lead is forgotten.
  let emailed = false;
  try {
    const html = emailShell(
      `<h2 style="margin:0 0 4px;font-size:18px;">New ${escHtml(meta.label.toLowerCase())}</h2>
       <p style="font-size:13px;color:#6B6D78;margin:0 0 18px;">Submitted from cardorentals.com${crm ? ' · added to HighLevel' : ''}</p>
       ${message ? messageHtml(message) : ''}
       ${fieldsHtml({ ...Object.fromEntries(Object.entries(fields).filter(([k]) => k !== meta.message)), 'SMS consent (customer care)': input.sms?.service === true ? 'Yes' : 'No', 'SMS consent (marketing)': input.sms?.marketing === true ? 'Yes' : 'No' })}`,
    );
    emailed = await sendEmail([meta.notify], `New ${meta.label.toLowerCase()}${name ? ' — ' + name : ''}`, html);
  } catch (e) {
    console.error('lead email failed', e);
  }

  return { ok: true, emailed, crm };
}
