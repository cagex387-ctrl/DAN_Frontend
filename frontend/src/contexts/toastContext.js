import { createContext, useContext } from 'react';

/** const toast = useToast();  toast.ok('Saved')  toast.error(err.message) */
export const ToastContext = createContext({ ok: () => {}, error: () => {} });
export const useToast = () => useContext(ToastContext);
