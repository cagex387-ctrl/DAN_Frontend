import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { DialogContext } from '../contexts/dialogContext';
import { createPortal } from 'react-dom';
import Icon from './Icon';
import { useFocusTrap } from '../hooks/useFocusTrap';

/**
 * App-styled confirm / prompt / notify dialogs. A bottom sheet on phones (thumb-reachable, big buttons, safe-area aware),
 * a centred card on larger screens. Promise-based so call sites read like window.confirm:  if (!(await dialog.confirm(...))) return;
 * Esc or tapping outside cancels; Enter confirms; the first field (or the safest button) is focused automatically.
 */
export default function DialogProvider({ children }) {
  const [queue, setQueue] = useState([]);   // several dialogs requested at once are shown one after another
  const current = queue[0] || null;

  const open = useCallback((spec) => new Promise((resolve) => setQueue((q) => [...q, { ...spec, resolve }])), []);
  const api = useMemo(() => ({
    confirm: (o) => open({ kind: 'confirm', ...o }),
    prompt: (o) => open({ kind: 'prompt', ...o }),
    notify: (o) => open({ kind: 'notify', ...o }),
  }), [open]);

  const finish = useCallback((value) => {
    setQueue((q) => { q[0]?.resolve(value); return q.slice(1); });
  }, []);

  return (
    <DialogContext.Provider value={api}>
      {children}
      {current && <Sheet key={queue.length + (current.title || '')} spec={current} onDone={finish} />}
    </DialogContext.Provider>
  );
}

function Sheet({ spec, onDone }) {
  const { kind, title, message, danger, confirmLabel, cancelLabel, label, placeholder, inputType = 'text',
    required = false, minLength = 0, maxLength = 200, requireText } = spec;
  const [value, setValue] = useState(spec.defaultValue ?? '');
  const uid = useId();
  const inputRef = useRef(null);
  const cancelRef = useRef(null);
  const okRef = useRef(null);
  const sheetRef = useRef(null);
  useFocusTrap(sheetRef, true);   // Tab stays inside, the app behind is inert (Esc / Enter are handled below)

  const cancelValue = kind === 'confirm' ? false : kind === 'prompt' ? null : true;
  const valid = kind !== 'prompt'
    || ((!required || value.trim().length > 0) && value.length >= minLength && (requireText == null || value === requireText));

  const submit = () => { if (valid) onDone(kind === 'prompt' ? value : true); };
  const cancel = () => onDone(cancelValue);

  // focus: the text field if there is one; for destructive confirmations the harmless "Cancel" (so a stray Enter can't delete)
  useEffect(() => {
    const previous = document.activeElement;
    (inputRef.current || (danger ? cancelRef.current : okRef.current) || okRef.current)?.focus();
    const scrollY = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = scrollY; previous?.focus?.(); };
  }, [danger]);

  useEffect(() => {
    // Capture phase + stopImmediatePropagation: while a dialog is open it owns the keyboard, so Esc closes only the
    // dialog (it must not also clear a selection or trigger another screen's Esc shortcut underneath).
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); cancel(); }
      else if (e.key === 'Enter' && kind !== 'prompt' && !(danger && document.activeElement === cancelRef.current)) { e.preventDefault(); e.stopImmediatePropagation(); submit(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  return createPortal(
    <div className="sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) cancel(); }}>
      <div ref={sheetRef} className={`sheet ${danger ? 'sheet-danger' : ''}`} role={danger ? 'alertdialog' : 'dialog'} aria-modal="true"
        aria-labelledby={`${uid}-t`} aria-describedby={message ? `${uid}-m` : undefined}>
        <div className="sheet-grab" aria-hidden="true" />
        <div className="sheet-head">
          {danger && <span className="sheet-icon"><Icon name="alert" size={22} /></span>}
          <h2 id={`${uid}-t`}>{title}</h2>
        </div>
        {message && <p id={`${uid}-m`} className="sheet-message">{message}</p>}

        {kind === 'prompt' && (
          <form onSubmit={(e) => { e.preventDefault(); submit(); }} className="sheet-form">
            {label && <label className="label" htmlFor={`${uid}-i`}>{label}</label>}
            <input id={`${uid}-i`} ref={inputRef} className="input" type={inputType} value={value} placeholder={placeholder}
              onChange={(e) => setValue(e.target.value)} maxLength={maxLength} autoComplete={inputType === 'password' ? 'new-password' : 'off'}
              autoCapitalize="off" spellCheck={false} enterKeyHint="done" />
            {requireText != null && <div className="muted" style={{ fontSize: '.8rem', marginTop: '-.5rem' }}>Type <b>{requireText}</b> to confirm.</div>}
            {minLength > 0 && value.length > 0 && value.length < minLength && <div className="muted" style={{ fontSize: '.8rem' }}>At least {minLength} characters.</div>}
          </form>
        )}

        <div className="sheet-actions">
          {kind !== 'notify' && <button type="button" ref={cancelRef} className="btn btn-secondary" onClick={cancel}>{cancelLabel || 'Cancel'}</button>}
          <button type="button" ref={okRef} className={`btn ${danger ? 'btn-danger' : ''}`} disabled={!valid} onClick={submit}>{confirmLabel || (kind === 'notify' ? 'OK' : 'Confirm')}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
