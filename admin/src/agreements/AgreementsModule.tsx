import { useEffect, useRef, useState, type FormEvent } from 'react';
import { TERMS_META } from '@shared/agreement-content';
import { createAgreement, updateAgreement, listAgreements, deleteAgreement, getSettings, setSettings as saveSettingsApi } from './api';
import type { AgreementRow, Settings } from './types';
import './agreements.css';

// Deployed HTTP function that serves the signed PDF (separate from the callables above).
const AGREEMENTS_FN_BASE = 'https://us-central1-cardo-website-2026.cloudfunctions.net/agreements';

function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export default function AgreementsModule() {
  // ----- Create form -----
  const [terms, setTerms] = useState<Record<string, string>>(() =>
    Object.fromEntries(TERMS_META.map((m) => [m.key, m.default])),
  );
  const [clientName, setClientName] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [addendum, setAddendum] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [sendResult, setSendResult] = useState<{ url: string; emailed: boolean; clientEmail: string; edited: boolean; notified: boolean } | null>(null);
  const [copied, setCopied] = useState(false);
  // Edit mode: the form above edits an unsigned agreement in place (same link).
  const [editing, setEditing] = useState<AgreementRow | null>(null);
  const [notifyClient, setNotifyClient] = useState(true);
  const formCardRef = useRef<HTMLElement>(null);

  // ----- Recent agreements -----
  const [agreements, setAgreements] = useState<AgreementRow[]>([]);
  const [listError, setListError] = useState('');
  const [listLoading, setListLoading] = useState(true);
  // Delete is two-step: the first click arms the row, the second commits.
  const [confirmToken, setConfirmToken] = useState<string | null>(null);
  const [deletingToken, setDeletingToken] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState('');

  // ----- Email settings -----
  const [settings, setSettingsState] = useState<Settings | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [notifyEmail, setNotifyEmail] = useState('');
  const [fromEmail, setFromEmail] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsSaved, setSettingsSaved] = useState(false);

  async function refreshList() {
    setListLoading(true);
    setListError('');
    try {
      const rows = await listAgreements();
      setAgreements(rows);
      setConfirmToken(null);
      setDeleteError('');
    } catch (err) {
      setListError((err as Error).message);
    } finally {
      setListLoading(false);
    }
  }

  async function loadSettings() {
    try {
      const s = await getSettings();
      setSettingsState(s);
      setNotifyEmail(s.notifyEmail || '');
      setFromEmail(s.fromEmail || '');
    } catch (err) {
      setSettingsError((err as Error).message);
    } finally {
      setSettingsLoaded(true);
    }
  }

  useEffect(() => {
    refreshList();
    loadSettings();
  }, []);

  function defaultTerms() {
    return Object.fromEntries(TERMS_META.map((m) => [m.key, m.default]));
  }

  function resetForm() {
    setTerms(defaultTerms());
    setClientName('');
    setClientEmail('');
    setAddendum('');
  }

  function startEdit(a: AgreementRow) {
    setEditing(a);
    // Keys missing from older agreements fall back to today's defaults.
    setTerms({ ...defaultTerms(), ...(a.terms || {}) });
    setClientName(a.clientName || '');
    setClientEmail(a.clientEmail || '');
    setAddendum(a.addendum || '');
    setNotifyClient(true);
    setSendError('');
    setSendResult(null);
    setConfirmToken(null);
    formCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function cancelEdit() {
    setEditing(null);
    setSendError('');
    resetForm();
  }

  function handleTermChange(key: string, value: string) {
    setTerms((t) => ({ ...t, [key]: value }));
  }

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    setSendError('');
    setSendResult(null);
    const trimmedEmail = clientEmail.trim();
    if (!trimmedEmail) {
      setSendError('Client email is required.');
      return;
    }
    setSending(true);
    try {
      const input = {
        clientName: clientName.trim(),
        clientEmail: trimmedEmail,
        terms,
        addendum,
        siteOrigin: window.location.origin,
      };
      const res = editing
        ? await updateAgreement({ ...input, token: editing.token, notifyClient })
        : await createAgreement(input);
      setSendResult({
        url: res.url, emailed: res.emailed, clientEmail: trimmedEmail,
        edited: !!editing, notified: editing ? notifyClient : true,
      });
      setEditing(null);
      resetForm();
      await refreshList();
    } catch (err) {
      setSendError((err as Error).message);
    } finally {
      setSending(false);
    }
  }

  async function handleCopy() {
    if (!sendResult) return;
    try {
      await navigator.clipboard.writeText(sendResult.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard API can fail (permissions, insecure context) — the link is still
      // visible/selectable in the readonly input above, so don't claim success.
    }
  }

  async function handleDelete(token: string) {
    setDeleteError('');
    setDeletingToken(token);
    try {
      await deleteAgreement(token);
      if (editing?.token === token) cancelEdit();
      setAgreements((rows) => rows.filter((r) => r.token !== token));
      setConfirmToken(null);
    } catch (err) {
      setDeleteError((err as Error).message);
    } finally {
      setDeletingToken(null);
    }
  }

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    setSettingsError('');
    setSettingsSaving(true);
    try {
      await saveSettingsApi({ notifyEmail: notifyEmail.trim(), fromEmail: fromEmail.trim() });
      setSettingsSaved(true);
      setTimeout(() => setSettingsSaved(false), 2400);
    } catch (err) {
      setSettingsError((err as Error).message);
    } finally {
      setSettingsSaving(false);
    }
  }

  return (
    <div className="agreements">
      {/* ----- Create & send ----- */}
      <section className={`ag-card${editing ? ' ag-card-editing' : ''}`} ref={formCardRef}>
        {editing ? (
          <>
            <div className="ag-kicker">Editing Agreement</div>
            <h1>Edit {editing.clientName || editing.clientEmail}&rsquo;s agreement</h1>
            <p className="ag-hint">
              Sent {fmtDate(editing.createdAt)}, not yet signed. Saving updates the agreement behind the
              link you already sent, so the client sees the new terms the next time they open it. If they
              have the old version open, they are asked to reload before they can sign.
            </p>
          </>
        ) : (
          <>
            <div className="ag-kicker">New Agreement</div>
            <h1>Send a Rental Management Agreement</h1>
            <p className="ag-hint">
              Set the commercial terms for this deal, then send. The client gets an email with a private
              signing link — no account needed. When they sign, the executed PDF is emailed to both of you.
            </p>
          </>
        )}

        <form onSubmit={handleSend}>
          <div className="ag-grid-2 ag-form-grid">
            <div>
              <div className="ag-ms-label">Key Commercial Terms</div>
              {TERMS_META.map((m) => (
                <div className="ag-term-row" key={m.key}>
                  <div className="ag-term-copy">
                    <div className="ag-term-name">{m.label}</div>
                    <div className="ag-term-sub">{m.sub}</div>
                  </div>
                  <div className="ag-unit-wrap">
                    {m.prefix && <span className="ag-unit-in ag-unit-left">{m.prefix}</span>}
                    <input
                      inputMode="decimal"
                      className={`ag-input ag-term-input${m.prefix ? ' ag-pl' : ''}${m.suffix ? ' ag-pr' : ''}`}
                      value={terms[m.key]}
                      onChange={(ev) => handleTermChange(m.key, ev.target.value)}
                    />
                    {m.suffix && <span className="ag-unit-in ag-unit-right">{m.suffix}</span>}
                  </div>
                </div>
              ))}
              <p className="ag-hint ag-hint-tight">
                Engagement fees show as &ldquo;$0 due at signing&rdquo; on the contract — they roll into
                the first payout.
              </p>
            </div>

            <div>
              <div className="ag-ms-label">Client</div>
              <div className="ag-field-stack">
                <label className="ag-field">
                  <span className="ag-field-label">Client Full Name</span>
                  <input
                    className="ag-input"
                    placeholder="Jane A. Owner"
                    value={clientName}
                    onChange={(ev) => setClientName(ev.target.value)}
                  />
                </label>
                <label className="ag-field">
                  <span className="ag-field-label">Client Email</span>
                  <input
                    className="ag-input"
                    inputMode="email"
                    placeholder="jane@email.com"
                    value={clientEmail}
                    onChange={(ev) => setClientEmail(ev.target.value)}
                  />
                </label>
                <label className="ag-field">
                  <span className="ag-field-label">Addendum (optional — shown on the contract)</span>
                  <textarea
                    rows={4}
                    className="ag-input ag-textarea"
                    placeholder="Optional additional terms agreed between Owner and Cardo…"
                    value={addendum}
                    onChange={(ev) => setAddendum(ev.target.value)}
                  />
                </label>
              </div>
            </div>
          </div>

          {editing && (
            <label className="ag-check">
              <input
                type="checkbox"
                checked={notifyClient}
                onChange={(ev) => setNotifyClient(ev.target.checked)}
              />
              <span>Email the client that the agreement was updated (same signing link)</span>
            </label>
          )}
          {sendError && <div className="ag-error-box">{sendError}</div>}
          <div className="ag-submit-row">
            <button className="ag-submit-btn" type="submit" disabled={sending}>
              {editing
                ? sending ? 'Saving…' : 'Save Changes'
                : sending ? 'Sending…' : 'Create & Send Signing Link'}
            </button>
            {editing && (
              <button className="ag-ghost-btn" type="button" disabled={sending} onClick={cancelEdit}>
                Cancel
              </button>
            )}
          </div>
        </form>

        {sendResult && (
          <div className="ag-result-box">
            <div className="ag-ms-label ag-result-label">{sendResult.edited ? 'Changes saved' : 'Link created'}</div>
            <p className="ag-hint ag-hint-tight">
              {sendResult.edited
                ? !sendResult.notified
                  ? `The agreement is updated. The client was not emailed; the signing link is unchanged:`
                  : sendResult.emailed
                    ? `The agreement is updated and ${sendResult.clientEmail} was emailed. The signing link is unchanged:`
                    : `The agreement is updated, but the email to ${sendResult.clientEmail} did not go out. The signing link is unchanged:`
                : sendResult.emailed
                  ? `Signing link emailed to ${sendResult.clientEmail}. You can also share it directly:`
                  : `Email isn't configured yet, so send this link to ${sendResult.clientEmail} yourself:`}
            </p>
            <div className="ag-link-row">
              <input className="ag-input ag-link-input" readOnly value={sendResult.url} />
              <button className="ag-ghost-btn" type="button" onClick={handleCopy}>
                {copied ? 'Copied ✓' : 'Copy'}
              </button>
            </div>
          </div>
        )}
      </section>

      {/* ----- Recent agreements ----- */}
      <section className="ag-card">
        <div className="ag-list-header">
          <div className="ag-ms-label">Recent Agreements</div>
          <button className="ag-text-btn" type="button" onClick={() => refreshList()}>
            Refresh
          </button>
        </div>
        {listError && <div className="ag-error-box">{listError}</div>}
        {deleteError && <div className="ag-error-box">{deleteError}</div>}
        <div className="ag-table-wrap">
          {!listLoading && !listError && agreements.length === 0 && (
            <p className="ag-hint">No agreements yet.</p>
          )}
          {agreements.length > 0 && (
            <table className="ag-table">
              <thead>
                <tr>
                  <th>Client</th>
                  <th>Status</th>
                  <th>Commission</th>
                  <th>Created</th>
                  <th>Signed</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {agreements.map((a) => {
                  const link = `${window.location.origin}/agreement/?t=${a.token}`;
                  const pdf = `${AGREEMENTS_FN_BASE}?action=pdf&t=${a.token}`;
                  return (
                    <tr key={a.token} className={editing?.token === a.token ? 'ag-row-editing' : undefined}>
                      <td>
                        <strong>{a.clientName || a.sigName || '—'}</strong>
                        <br />
                        <span className="ag-hint ag-hint-inline">{a.clientEmail}</span>
                      </td>
                      <td>
                        <span className={`ag-status ag-status-${a.status}`}>{a.status}</span>
                      </td>
                      <td>{a.terms?.commissionPct ?? '—'}%</td>
                      <td>{fmtDate(a.createdAt)}</td>
                      <td>{fmtDate(a.signedAt)}</td>
                      <td className="ag-row-actions">
                        {confirmToken === a.token ? (
                          <div className="ag-confirm">
                            <span className="ag-confirm-q">
                              {a.status === 'signed'
                                ? 'Delete this signed agreement and its executed PDF?'
                                : 'Delete this agreement? The signing link stops working.'}
                            </span>
                            <span className="ag-confirm-actions">
                              <button
                                className="ag-danger-btn"
                                type="button"
                                disabled={deletingToken === a.token}
                                onClick={() => handleDelete(a.token)}
                              >
                                {deletingToken === a.token ? 'Deleting…' : 'Delete permanently'}
                              </button>
                              <button
                                className="ag-text-btn ag-cancel-btn"
                                type="button"
                                disabled={deletingToken === a.token}
                                onClick={() => setConfirmToken(null)}
                              >
                                Cancel
                              </button>
                            </span>
                          </div>
                        ) : (
                          <>
                            <a href={link} target="_blank" rel="noopener noreferrer">
                              Open
                            </a>
                            {a.status === 'sent' && (
                              <>
                                {' · '}
                                <button
                                  className="ag-text-btn ag-edit-btn"
                                  type="button"
                                  disabled={editing?.token === a.token}
                                  onClick={() => startEdit(a)}
                                >
                                  {editing?.token === a.token ? 'Editing' : 'Edit'}
                                </button>
                              </>
                            )}
                            {a.status === 'signed' && (
                              <>
                                {' · '}
                                <a href={pdf} target="_blank" rel="noopener noreferrer">
                                  PDF
                                </a>
                              </>
                            )}
                            {' · '}
                            <button
                              className="ag-text-btn ag-delete-btn"
                              type="button"
                              onClick={() => { setDeleteError(''); setConfirmToken(a.token); }}
                            >
                              Delete
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </section>

      {/* ----- Email settings ----- */}
      <section className="ag-card">
        <details>
          <summary className="ag-ms-label ag-summary">Email Settings</summary>
          <p className="ag-hint ag-hint-tight">
            Emails are sent through{' '}
            <a href="https://resend.com" target="_blank" rel="noopener noreferrer">
              Resend
            </a>
            . The API key lives in Secret Manager now — set it there if it isn&rsquo;t on file yet.
            Until a key is on file, links are still created — just copy and send them yourself.
          </p>
          <form onSubmit={handleSaveSettings}>
            <div className="ag-grid-2 ag-settings-grid">
              <div className="ag-field">
                <span className="ag-field-label">Resend API Key</span>
                <span className={`ag-key-status ${settings?.hasResendKey ? 'ag-key-on' : 'ag-key-off'}`}>
                  {settings
                    ? settings.hasResendKey
                      ? 'Key on file'
                      : 'Not set — emails disabled'
                    : settingsLoaded
                      ? '— unavailable'
                      : 'Loading…'}
                </span>
              </div>
              <label className="ag-field">
                <span className="ag-field-label">From Address</span>
                <input
                  className="ag-input"
                  placeholder="Cardo Vacation Rentals <owners@cardorentals.com>"
                  value={fromEmail}
                  onChange={(ev) => setFromEmail(ev.target.value)}
                />
              </label>
              <label className="ag-field">
                <span className="ag-field-label">Notify Email (gets the signed PDF)</span>
                <input
                  className="ag-input"
                  placeholder="rich@cardorentals.com"
                  value={notifyEmail}
                  onChange={(ev) => setNotifyEmail(ev.target.value)}
                />
              </label>
            </div>
            {settingsError && <div className="ag-error-box">{settingsError}</div>}
            <div className="ag-settings-actions">
              <button className="ag-ghost-btn" type="submit" disabled={settingsSaving}>
                {settingsSaving ? 'Saving…' : 'Save Settings'}
              </button>
              {settingsSaved && <span className="ag-hint ag-saved">Saved ✓</span>}
            </div>
          </form>
        </details>
      </section>
    </div>
  );
}
