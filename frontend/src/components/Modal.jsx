import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useFocusTrap } from '../hooks/useFocusTrap';

/**
 * A dialog that behaves like one for keyboard and screen-reader users: focus is trapped inside, Escape closes,
 * the app behind it is inert, and focus returns to the button that opened it. Rendered outside #root so that
 * hiding the app does not hide the dialog. A bottom sheet on phones, a centred card on larger screens.
 */
export default function Modal({ label, onClose, className = '', children }) {
  const ref = useRef(null);
  useFocusTrap(ref, true, onClose);
  return createPortal(
    <div className="sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={`sheet ${className}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
        <div className="sheet-grab" aria-hidden="true" />
        {children}
      </div>
    </div>,
    document.body,
  );
}
