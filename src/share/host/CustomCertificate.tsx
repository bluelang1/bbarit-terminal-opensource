// Where the host's own certificate for HTTPS is. Part of the ShareDialog. Only paths and a name pass
// through here: the Rust side reads the files, and says nothing of what is in them.
import { useEffect, useId, useRef, useState } from 'react';
import { shareError, type CustomTls, type ShareApi, type ShareErrorCode } from './shareApi';
import { errorText, fill, type ShareStrings } from './strings';
import { useShareAction } from './useShareAction';

const NOTHING: CustomTls = { certPath: '', keyPath: '', hostName: '' };

/** About what is in the fields now. */
type Finding = { validUntil: number } | { problem: ShareErrorCode } | 'cleared' | 'noFileDialog';

export interface CustomCertificateProps {
  s: ShareStrings;
  api: ShareApi;
  /** The app's language setting, for the date. */
  language: string;
  /** The private address chosen. */
  address: string;
  disabled: boolean;
  /** What failed with the settings before may work now. */
  onSaved(): void;
}

export function CustomCertificate({ s, api, language, address, disabled, onSaved }: CustomCertificateProps) {
  const [saved, setSaved] = useState<CustomTls | null>(null);
  const [draft, setDraft] = useState(NOTHING);
  const [finding, setFinding] = useState<Finding | null>(null);
  const saving = useShareAction();
  /** The host was faster than the saved settings. */
  const touched = useRef(false);
  const certRef = useRef<HTMLInputElement | null>(null);
  const id = useId();

  useEffect(() => {
    let left = false;
    const say = (next: Finding) => { if (!left && !touched.current) setFinding(next); };
    const load = async () => {
      const files = await api.customTls();
      if (left || !files) return;
      setSaved((now) => now ?? files);
      if (touched.current) return;
      setDraft(files);
      // It may have expired since, or the files may be gone.
      say({ validUntil: (await api.checkCustomTls(files)).expiresAt });
    };
    load().catch((error: unknown) => say({ problem: shareError(error).code }));
    return () => { left = true; };
  }, [api]);

  const kept = saved ?? NOTHING;
  const unsaved = draft.certPath !== kept.certPath || draft.keyPath !== kept.keyPath || draft.hostName !== kept.hostName;
  const problem = saving.problem?.code ?? (finding && typeof finding === 'object' && 'problem' in finding ? finding.problem : null);
  const date = (time: number) => new Intl.DateTimeFormat(language, { dateStyle: 'long' }).format(time);

  const edit = (change: Partial<CustomTls>) => {
    touched.current = true;
    setDraft((old) => ({ ...old, ...change }));
    setFinding(null);
    saving.clearProblem();
  };
  const save = async () => {
    touched.current = true;
    setFinding(null);
    const done = await saving.run(async () => {
      const { expiresAt } = await api.setCustomTls(draft);
      // As it was kept: the name in lower case, for example.
      return { validUntil: expiresAt, files: await api.customTls() ?? draft };
    });
    if (!done) return;
    setSaved(done.value.files);
    setDraft(done.value.files);
    setFinding({ validUntil: done.value.validUntil });
    onSaved();
  };
  const clear = async () => {
    touched.current = true;
    setFinding(null);
    if (!await saving.run(() => api.clearCustomTls())) return;
    setSaved(null);
    setDraft(NOTHING);
    setFinding('cleared');
    // The button is gone now.
    certRef.current?.focus();
  };
  const pick = async (field: 'certPath' | 'keyPath', title: string) => {
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      // No filter: these files have all kinds of endings.
      const path = await open({ multiple: false, directory: false, title });
      if (typeof path === 'string') edit({ [field]: path });
    } catch { setFinding('noFileDialog'); }
  };

  const field = (name: keyof CustomTls, label: string, placeholder: string) => (
    <>
      <label className="share-host-label" htmlFor={`${id}-${name}`}>{label}</label>
      <div className="share-host-row">
        <input
          ref={name === 'certPath' ? certRef : undefined}
          id={`${id}-${name}`}
          type="text"
          className="share-host-input"
          value={draft[name]}
          placeholder={placeholder}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          disabled={disabled}
          // Not disabled while it works, which would take the focus away.
          readOnly={saving.busy}
          aria-describedby={name === 'hostName' ? `${id}-help` : undefined}
          onChange={(e) => edit({ [name]: e.target.value })}
        />
        {name !== 'hostName' && (
          <button
            type="button"
            className="ui-button"
            disabled={disabled}
            aria-label={`${label}: ${s.pickFile}`}
            onClick={() => { if (!saving.busy) void pick(name, label); }}
          >
            {s.pickFile}
          </button>
        )}
      </div>
    </>
  );

  return (
    <form className="share-host-section share-host-under" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      {field('certPath', s.certFile, '/…/fullchain.pem')}
      {field('keyPath', s.keyFile, '/…/privkey.pem')}
      {field('hostName', s.certHostName, 'mac.example.com')}
      <p id={`${id}-help`} className="share-host-note">{fill(s.certHelp, { address })}</p>
      <div className="share-host-row">
        <button type="submit" className="ui-button ui-button-primary" disabled={disabled}>
          {saving.busy ? s.working : s.certSave}
        </button>
        {saved && <button type="button" className="ui-button" disabled={disabled} onClick={() => { void clear(); }}>{s.certClear}</button>}
      </div>
      {problem && <p className="share-host-note share-host-bad" role="alert">{errorText(problem, s)}</p>}
      {finding === 'noFileDialog' && <p className="share-host-note share-host-bad" role="alert">{s.pickFileFailed}</p>}
      {finding === 'cleared' && <p className="share-host-note" role="status">{s.certCleared}</p>}
      {finding && typeof finding === 'object' && 'validUntil' in finding && (
        <p className="share-host-note" role="status">{fill(s.certFine, { date: date(finding.validUntil) })}</p>
      )}
      {unsaved && !saving.busy && <p className="share-host-note share-host-warn" role="status">{s.certUnsaved}</p>}
    </form>
  );
}
