import { useLayoutEffect, type RefObject } from 'react';

// Wait for click so the editor changing height cannot redirect the original press.
export function useDismissUnchangedEdit(
  editor: RefObject<HTMLElement | null>,
  unchanged: boolean,
  dismiss: () => void,
) {
  useLayoutEffect(() => {
    if (!unchanged) return;
    function leave(event: MouseEvent) {
      if (!editor.current || event.composedPath().includes(editor.current)) return;
      if (
        event.target instanceof Element &&
        event.target.closest('button')?.form === editor.current
      )
        return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          '.sheet-time-picker, .task-prerequisite-picker, [role="listbox"], .item-footer .sheet-actions',
        )
      )
        return;
      dismiss();
    }
    document.addEventListener('click', leave, true);
    return () => document.removeEventListener('click', leave, true);
  }, [editor, unchanged, dismiss]);
}
