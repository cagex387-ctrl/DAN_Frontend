import { useState, useCallback, useMemo, useRef } from 'react';
import { ToastContext } from '../contexts/toastContext';
import Icon from './Icon';

// Short messages for the result of an action. Announced to screen readers, dismissable, and they stay long enough to read
// (errors stay longer). Replaces the per-panel inline "msg" alert boxes.
export default function ToastProvider({ children }) {
  const [items, setItems] = useState([]);
  const seq = useRef(0);

  const dismiss = useCallback((id) => setItems((l) => l.filter((t) => t.id !== id)), []);
  const push = useCallback((ok, text) => {
    const id = ++seq.current;
    setItems((l) => [...l.slice(-3), { id, ok, text }]);
    setTimeout(() => dismiss(id), ok ? 7000 : 14000);
  }, [dismiss]);
  const api = useMemo(() => ({ ok: (t) => push(true, t), error: (t) => push(false, t) }), [push]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toasts" role="region" aria-label="Notifications">
        {items.map((t) => (
          <div key={t.id} className={`toast-msg ${t.ok ? 'ok' : 'err'}`} role={t.ok ? 'status' : 'alert'}>
            <Icon name={t.ok ? 'check' : 'alert'} size={16} />
            <span>{t.text}</span>
            <button type="button" className="icon-btn" onClick={() => dismiss(t.id)} aria-label="Dismiss"><Icon name="x" size={14} /></button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}
