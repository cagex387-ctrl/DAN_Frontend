import { useContext } from 'react';
import { DialogContext } from '../contexts/dialogContext';

/**
 * const dialog = useDialog();
 *   await dialog.confirm({ title, message, confirmLabel, cancelLabel, danger })            -> true | false
 *   await dialog.prompt({ title, message, label, defaultValue, placeholder, inputType,
 *                         required, minLength, maxLength, requireText, confirmLabel, danger }) -> string | null (cancelled)
 *   await dialog.notify({ title, message })                                                   -> true
 */
export const useDialog = () => useContext(DialogContext);
