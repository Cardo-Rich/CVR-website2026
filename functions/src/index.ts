import { onRequest, onCall, HttpsError } from 'firebase-functions/v2/https';
import { defineSecret, defineString } from 'firebase-functions/params';
import { getAuth } from 'firebase-admin/auth';
import { getDb, getBucket, getAdminApp } from './db.js';
import { makeSendEmail, signingInviteHtml, signingUpdatedHtml } from './email.js';
import { buildPdf } from './pdf.js';
import {
  createAgreement, updateAgreement, getAgreementPublic, signAgreement, listAgreements, deleteAgreement,
  getSettings, setSettings, HttpErr, isValidToken,
} from './actions.js';
import { resolveAdmin } from './claims.js';
import { getSlots, book as ghlBook, addNote as ghlAddNote, type GhlConfig } from './ghl.js';
import { handleLead } from './lead.js';
import { spamReason, rateLimited, recordAlert, clientIp } from './spam.js';
import { getContent, getContentForAdmin, setCaseStudies, setReviews, setSections, setFeaturedHomes, setGuestPhotos, setTeamMembers, setOwnerTestimonials, setNeighborhoods, publishDrafts, discardDrafts, syncGoogleReviews } from './siteContent.js';
import { saveDraft, publishArticle, deleteArticle, discardDraft, listRevisions, restoreRevision, NotFound } from './articles.js';
import { previewPath } from './article.js';
import { requestDeploy } from './deploy.js';
import type { AgreementDoc } from './types.js';

const RESEND_API_KEY = defineSecret('RESEND_API_KEY');

// ---- GoHighLevel booking config (token is a secret; IDs are plain params) ----
const GHL_API_TOKEN = defineSecret('GHL_API_TOKEN');
const GHL_CALENDAR_ID = defineString('GHL_CALENDAR_ID', { default: '' });
const GHL_LOCATION_ID = defineString('GHL_LOCATION_ID', { default: '' });
const GHL_TIMEZONE = defineString('GHL_TIMEZONE', { default: 'America/Los_Angeles' });
const ghlCfg: GhlConfig = {
  // "unset" is the CI-seeded placeholder for a not-yet-provided secret.
  token: () => { const t = GHL_API_TOKEN.value(); return t === 'unset' ? '' : t; },
  calendarId: () => GHL_CALENDAR_ID.value(),
  locationId: () => GHL_LOCATION_ID.value(),
  timezone: () => GHL_TIMEZONE.value() || 'America/Los_Angeles',
};
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function requireAdmin(auth: { token?: { admin?: boolean; [key: string]: unknown } } | undefined) {
  if (!auth?.token?.admin) throw new HttpsError('permission-denied', 'Admin access required.');
}

// ---- Owner-facing, token-guarded HTTPS (mirrors today's request contract) ----
export const agreements = onRequest({ secrets: [RESEND_API_KEY], cors: false }, async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.set(k, v));
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  try {
    const db = getDb();
    if (req.method === 'GET' && req.query.action === 'pdf') {
      const token = String(req.query.t || '');
      if (!isValidToken(token)) throw new HttpErr('Agreement not found', 404);
      const snap = await db.doc(`agreements/${token}`).get();
      if (!snap.exists) throw new HttpErr('Agreement not found', 404);
      const doc = snap.data() as AgreementDoc;
      const bytes = doc.pdfPath
        ? (await getBucket().file(doc.pdfPath).download())[0]
        : Buffer.from(await buildPdf(doc));
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', 'inline; filename="Cardo-Rental-Management-Agreement.pdf"');
      res.status(200).send(bytes);
      return;
    }
    const body = req.body ?? {};
    if (body.action === 'get') { res.json(await getAgreementPublic(db, String(body.token || ''))); return; }
    if (body.action === 'sign') {
      const settings = await getSettings(db);
      const send = makeSendEmail(RESEND_API_KEY.value(), settings);
      res.json(await signAgreement(db, getBucket(), String(body.token || ''), body, send));
      return;
    }
    res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    const status = (e as HttpErr).status ?? 500;
    if (status === 500) console.error(e);
    res.status(status).json({ error: (e as Error).message || 'Server error' });
  }
});

// ---- Public GHL booking proxy (owners lead form) ----
// GET  /api/ghl?action=slots&days=21  → real free slots (grouped by day)
// POST /api/ghl  {action:'book', ...contact + startIso}  → upsert contact + appointment
// POST /api/ghl  {action:'note', contactId, text}        → attach property details as a CRM note
// Returns { configured:false } when the GHL env vars are unset, so the
// front-end falls back to its offline scheduler and nothing breaks.
export const ghl = onRequest({ secrets: [GHL_API_TOKEN], cors: false }, async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.set(k, v));
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  const configured = !!(ghlCfg.token() && ghlCfg.calendarId() && ghlCfg.locationId());
  try {
    if (req.method === 'GET' && req.query.action === 'slots') {
      if (!configured) { res.json({ configured: false }); return; }
      const days = Math.min(31, Math.max(1, parseInt(String(req.query.days || '21'), 10) || 21));
      res.json({ configured: true, timezone: ghlCfg.timezone(), days: await getSlots(ghlCfg, days) });
      return;
    }
    const body = req.body ?? {};
    if (body.action === 'book') {
      if (!configured) { res.json({ configured: false }); return; }
      // Spam screen before writing a contact + holding a calendar slot.
      const reason = spamReason(body);
      if (reason) { console.warn('[LEAD_SPAM] booking dropped:', reason, clientIp(req)); res.json({ configured: true, dropped: true }); return; }
      if (await rateLimited(getDb(), clientIp(req), 5, 60 * 60 * 1000)) { console.warn('[LEAD_SPAM] booking rate-limited:', clientIp(req)); res.json({ configured: true, dropped: true }); return; }
      try {
        res.json({ configured: true, ...(await ghlBook(ghlCfg, body)) });
      } catch (e) {
        await recordAlert(getDb(), 'booking_failed', { email: body.email, phone: body.phone, startIso: body.startIso, error: (e as Error).message });
        throw e;
      }
      return;
    }
    if (body.action === 'note') {
      if (!configured) { res.json({ configured: false }); return; }
      await ghlAddNote(ghlCfg, String(body.contactId || ''), String(body.text || ''));
      res.json({ configured: true, ok: true });
      return;
    }
    res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error('ghl error', e);
    res.status(502).json({ error: (e as Error).message || 'GHL request failed' });
  }
});

// ---- Public lead intake (referral / vendor / cost-seg forms) ----
// POST /api/lead {type, name, email, phone, fields} → tags the lead into
// HighLevel (contact + note, plus an opportunity for cost-seg) and emails the
// right internal inbox. CRM and email each degrade independently.
export const lead = onRequest({ secrets: [GHL_API_TOKEN, RESEND_API_KEY], cors: false }, async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.set(k, v));
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  try {
    const body = req.body ?? {};
    const ip = clientIp(req);
    // Spam screen first — drop junk silently (look like success so bots move on)
    // and never let it reach the CRM or trigger GHL notification workflows.
    const reason = spamReason(body);
    if (reason) { console.warn('[LEAD_SPAM] lead dropped:', reason, ip); res.json({ ok: true, emailed: false, crm: false, dropped: true }); return; }
    if (await rateLimited(getDb(), ip, 5, 60 * 60 * 1000)) { console.warn('[LEAD_SPAM] lead rate-limited:', ip); res.json({ ok: true, emailed: false, crm: false, dropped: true }); return; }

    const settings = await getSettings(getDb());
    const send = makeSendEmail(RESEND_API_KEY.value(), settings);
    const result = await handleLead(ghlCfg, send, body);
    // Loud failure: a real lead that did NOT make it into the CRM is a lost lead.
    if (!result.crm) await recordAlert(getDb(), 'lead_crm_failed', { type: body.type, email: body.email, phone: body.phone });
    res.json(result);
  } catch (e) {
    console.error('lead error', e);
    await recordAlert(getDb(), 'lead_error', { type: (req.body ?? {}).type, error: (e as Error).message });
    res.status(400).json({ error: (e as Error).message || 'Lead submission failed' });
  }
});

// ---- Site content: public read + admin CMS write + Google reviews sync ----
const GOOGLE_PLACES_API_KEY = defineSecret('GOOGLE_PLACES_API_KEY');
// Fine-grained GitHub token with Actions: read+write on the site repo. Lets a
// publish or a draft save rebuild the site so its static page exists.
const GITHUB_DEPLOY_TOKEN = defineSecret('GITHUB_DEPLOY_TOKEN');

// GET /api/content → { caseStudies, reviews }. CDN-cached; the static site
// hydrates from this and falls back to its baked-in copy when unavailable.
export const content = onRequest({ cors: false }, async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.set(k, v));
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  try {
    const data = await getContent(getDb(), true);
    res.set('Cache-Control', 'public, max-age=300, s-maxage=600');
    res.json(data);
  } catch (e) {
    console.error('content error', e);
    res.status(500).json({ error: 'content unavailable' });
  }
});

// Admin reads draft-over-published so inline editing previews unpublished work.
export const adminContentGet = onCall(async (req) => {
  requireAdmin(req.auth);
  return getContentForAdmin(getDb());
});
// Inline edits are saved as DRAFT; nothing reaches the public site until publish.
export const adminContentSet = onCall(async (req) => {
  requireAdmin(req.auth);
  try {
    if (req.data?.caseStudies) await setCaseStudies(getDb(), req.data.caseStudies);
    if (req.data?.reviews) await setReviews(getDb(), req.data.reviews);
    if (req.data?.sections) await setSections(getDb(), req.data.sections);
    if (req.data?.featuredHomes) await setFeaturedHomes(getDb(), req.data.featuredHomes);
    if (req.data?.guestPhotos) await setGuestPhotos(getDb(), req.data.guestPhotos);
    if (req.data?.teamMembers) await setTeamMembers(getDb(), req.data.teamMembers);
    if (req.data?.ownerTestimonials) await setOwnerTestimonials(getDb(), req.data.ownerTestimonials);
    if (req.data?.neighborhoods) await setNeighborhoods(getDb(), req.data.neighborhoods);
    return { ok: true };
  } catch (e) { console.error('adminContentSet', e); throw new HttpsError('internal', (e as Error).message || 'Save failed'); }
});
// Promote all pending drafts to published. The public /api/content immediately
// serves the new content and the hydrated sections update live, so no rebuild
// is required for changes to appear.
export const adminPublish = onCall({ secrets: [GITHUB_DEPLOY_TOKEN] }, async (req) => {
  requireAdmin(req.auth);
  try {
    const result = await publishDrafts(getDb());
    const rebuild = await requestDeploy(getDb(), GITHUB_DEPLOY_TOKEN.value(), 'publish', { hostingOnly: true });
    return { ok: true, ...result, rebuild };
  } catch (e) { console.error('adminPublish', e); throw new HttpsError('internal', (e as Error).message || 'Publish failed'); }
});
export const adminDiscardDraft = onCall(async (req) => {
  requireAdmin(req.auth);
  try {
    return { ok: true, ...(await discardDrafts(getDb())) };
  } catch (e) { console.error('adminDiscardDraft', e); throw new HttpsError('internal', (e as Error).message || 'Discard failed'); }
});

// ---- Journal articles: one Firestore document per article ----
// Every save is a draft with an unlisted preview page; publishing is a
// separate step. Each mutation asks GitHub to rebuild the site (hosting only)
// so the static article or preview page exists a few minutes later.
function articleError(e: unknown, fallback: string): never {
  if (e instanceof NotFound) throw new HttpsError('not-found', e.message);
  const msg = (e as Error).message || fallback;
  if (/required/i.test(msg)) throw new HttpsError('invalid-argument', msg);
  console.error(fallback, e);
  throw new HttpsError('internal', msg);
}
export const adminArticleSave = onCall({ secrets: [GITHUB_DEPLOY_TOKEN] }, async (req) => {
  requireAdmin(req.auth);
  try {
    const draft = await saveDraft(getDb(), req.data?.article, 'admin');
    const rebuild = await requestDeploy(getDb(), GITHUB_DEPLOY_TOKEN.value(), `draft:${draft.slug}`, { hostingOnly: true });
    return { ok: true, slug: draft.slug, previewKey: draft.previewKey, previewPath: previewPath(draft.previewKey), rebuild };
  } catch (e) { articleError(e, 'Save failed'); }
});
export const adminArticlePublish = onCall({ secrets: [GITHUB_DEPLOY_TOKEN] }, async (req) => {
  requireAdmin(req.auth);
  try {
    const pub = await publishArticle(getDb(), String(req.data?.slug || ''));
    const rebuild = await requestDeploy(getDb(), GITHUB_DEPLOY_TOKEN.value(), `publish:${pub.slug}`, { hostingOnly: true });
    return { ok: true, slug: pub.slug, publishedAt: pub.publishedAt, rebuild };
  } catch (e) { articleError(e, 'Publish failed'); }
});
export const adminArticleDelete = onCall({ secrets: [GITHUB_DEPLOY_TOKEN] }, async (req) => {
  requireAdmin(req.auth);
  try {
    const slug = String(req.data?.slug || '');
    const result = await deleteArticle(getDb(), slug);
    const rebuild = await requestDeploy(getDb(), GITHUB_DEPLOY_TOKEN.value(), `delete:${slug}`, { hostingOnly: true });
    return { ok: true, ...result, rebuild };
  } catch (e) { articleError(e, 'Delete failed'); }
});
export const adminArticleDiscard = onCall(async (req) => {
  requireAdmin(req.auth);
  try {
    return { ok: true, discarded: await discardDraft(getDb(), String(req.data?.slug || '')) };
  } catch (e) { articleError(e, 'Discard failed'); }
});
export const adminArticleRevisions = onCall(async (req) => {
  requireAdmin(req.auth);
  try {
    return { ok: true, revisions: await listRevisions(getDb(), String(req.data?.slug || '')) };
  } catch (e) { articleError(e, 'Could not load history'); }
});
export const adminArticleRestore = onCall(async (req) => {
  requireAdmin(req.auth);
  try {
    const draft = await restoreRevision(getDb(), String(req.data?.slug || ''), String(req.data?.revisionId || ''));
    return { ok: true, slug: draft.slug, previewKey: draft.previewKey, previewPath: previewPath(draft.previewKey) };
  } catch (e) { articleError(e, 'Restore failed'); }
});
export const adminSyncGoogleReviews = onCall({ secrets: [GOOGLE_PLACES_API_KEY] }, async (req) => {
  requireAdmin(req.auth);
  const key = GOOGLE_PLACES_API_KEY.value();
  try {
    return await syncGoogleReviews(getDb(), key === 'unset' ? '' : key, req.data?.placeId);
  } catch (e) {
    throw new HttpsError('failed-precondition', (e as Error).message);
  }
});

// ---- Staff callables (require the admin claim) ----
export const adminCreate = onCall({ secrets: [RESEND_API_KEY] }, async (req) => {
  requireAdmin(req.auth);
  let doc;
  try {
    doc = await createAgreement(getDb(), req.data);
  } catch (e) {
    if (e instanceof HttpErr && e.status === 400) throw new HttpsError('invalid-argument', e.message);
    throw e; // real failures propagate and log as internal errors
  }
  const origin = String(req.data?.siteOrigin || '').replace(/\/$/, '');
  const url = `${origin}/agreement/?t=${doc.token}`;
  let emailed = false;
  try {
    const settings = await getSettings(getDb());
    const send = makeSendEmail(RESEND_API_KEY.value(), settings);
    emailed = await send([doc.clientEmail], 'Your Cardo Vacation Rentals management agreement is ready to sign', signingInviteHtml(doc.clientName || '', url));
  } catch (e) { console.error('invite email failed', e); }
  return { token: doc.token, url, emailed };
});
// Edit an unsigned agreement in place (same token, so the client's link keeps
// working). Optionally re-emails the client so they know the terms changed.
export const adminUpdate = onCall({ secrets: [RESEND_API_KEY] }, async (req) => {
  requireAdmin(req.auth);
  let doc;
  try {
    doc = await updateAgreement(getDb(), String(req.data?.token || ''), req.data);
  } catch (e) {
    if (e instanceof HttpErr) {
      const code = e.status === 404 ? 'not-found' : e.status === 409 ? 'failed-precondition' : 'invalid-argument';
      throw new HttpsError(code, e.message);
    }
    throw e; // real failures propagate and log as internal errors
  }
  const origin = String(req.data?.siteOrigin || '').replace(/\/$/, '');
  const url = `${origin}/agreement/?t=${doc.token}`;
  let emailed = false;
  if (req.data?.notifyClient) {
    try {
      const settings = await getSettings(getDb());
      const send = makeSendEmail(RESEND_API_KEY.value(), settings);
      emailed = await send([doc.clientEmail], 'Your Cardo Vacation Rentals management agreement has been updated', signingUpdatedHtml(doc.clientName || '', url));
    } catch (e) { console.error('update email failed', e); }
  }
  return { token: doc.token, url, emailed };
});
export const adminList = onCall(async (req) => { requireAdmin(req.auth); return { agreements: await listAgreements(getDb()) }; });
export const adminDelete = onCall(async (req) => {
  requireAdmin(req.auth);
  try {
    return await deleteAgreement(getDb(), getBucket(), String(req.data?.token || ''));
  } catch (e) {
    if (e instanceof HttpErr) throw new HttpsError(e.status === 404 ? 'not-found' : 'invalid-argument', e.message);
    throw e; // real failures propagate and log as internal errors
  }
});
export const adminGetSettings = onCall({ secrets: [RESEND_API_KEY] }, async (req) => {
  requireAdmin(req.auth);
  const s = await getSettings(getDb());
  return { ...s, hasResendKey: !!RESEND_API_KEY.value() };
});
export const adminSetSettings = onCall(async (req) => { requireAdmin(req.auth); await setSettings(getDb(), req.data); return { ok: true }; });

// ---- Claim bootstrap: any signed-in user calls this; allowlist decides ----
export const bootstrapAdmin = onCall(async (req) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const t = req.auth.token as { email?: string; email_verified?: boolean; firebase?: { sign_in_provider?: string } };
  const verified = t.email_verified === true && t.firebase?.sign_in_provider === 'google.com';
  const isAdmin = verified ? await resolveAdmin(getDb(), t.email) : false;
  await getAuth(getAdminApp()).setCustomUserClaims(req.auth.uid, { admin: isAdmin }); // only 'admin' claim today; overwrites the claims object
  return { admin: isAdmin };
});
