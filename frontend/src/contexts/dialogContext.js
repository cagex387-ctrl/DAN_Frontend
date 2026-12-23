import { createContext } from 'react';

// In-app replacement for window.confirm / window.prompt / window.alert (see components/DialogProvider.jsx).
export const DialogContext = createContext(null);
