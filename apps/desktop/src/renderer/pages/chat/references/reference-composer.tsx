import { t } from '../../../i18n/locale.js';
import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ClipboardEvent,
  type KeyboardEvent,
  type Ref,
} from 'react';
import type { MessageReference } from '@hi-harness/contracts';
import {
  referenceClipboardText,
  referenceDeleteRange,
  referenceSegments,
  referenceToken,
} from './reference-draft.js';

const trailingLine = 'br[data-composer-trailing-line]';

function syncTrailingLine(root: HTMLDivElement, value: string) {
  const placeholder = root.querySelector(trailingLine);
  if (value && !value.endsWith('\n')) {
    placeholder?.remove();
  } else if (!placeholder) {
    // Give WebKit a line box for the caret in an empty editor or after a final newline.
    const br = document.createElement('br');
    br.dataset.composerTrailingLine = '';
    root.append(br);
  }
}

export interface ReferenceComposerHandle {
  focus(): void;
  readonly selectionStart: number;
  readonly selectionEnd: number;
  setSelectionRange(start: number, end: number): void;
}

/** Text plus atomic reference nodes; the editable DOM is not reconciled while typing/IME is active. */
export function ReferenceComposer({
  ref,
  value,
  references,
  disabled,
  agentName,
  placeholder = t('desktop.referenceComposer.messagePlaceholder', { agent: agentName }),
  isComposing,
  onCompositionChange,
  onChange,
  onPaste,
  onKeyDown,
  onPreview,
  onFocus,
  ...aria
}: {
  ref: Ref<ReferenceComposerHandle>;
  value: string;
  references: readonly MessageReference[];
  disabled: boolean;
  agentName: string;
  placeholder?: string | undefined;
  'aria-describedby'?: string | undefined;
  isComposing: boolean;
  onCompositionChange: (active: boolean) => void;
  onChange: (value: string, caret: number) => void;
  onPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onPreview: (reference: MessageReference) => void;
  onFocus: () => void;
  'aria-expanded': boolean;
  'aria-controls': string | undefined;
  'aria-activedescendant': string | undefined;
  'aria-autocomplete': 'list';
}) {
  const editor = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const selection = useRef({ start: value.length, end: value.length });
  const renderedIcons = useRef('');
  const pendingCaret = useRef<number | undefined>(undefined);
  function read(node: Node): string {
    // WebKit may keep a BR and empty text nodes after deleting the last content.
    if (
      node === editor.current &&
      node.textContent === '' &&
      editor.current?.childElementCount === 1 &&
      editor.current.firstElementChild?.nodeName === 'BR'
    )
      return '';
    if (node instanceof HTMLElement && node.dataset.referenceId)
      return referenceToken(node.dataset.referenceId);
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node instanceof HTMLBRElement) return node.matches(trailingLine) ? '' : '\n';
    return [...node.childNodes].map(read).join('');
  }
  function rememberSelection() {
    const root = editor.current;
    const current = window.getSelection();
    if (!root || !current?.rangeCount) return selection.current;
    const range = current.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer))
      return selection.current;
    const before = document.createRange();
    before.selectNodeContents(root);
    before.setEnd(range.startContainer, range.startOffset);
    const start = read(before.cloneContents()).length;
    before.setEnd(range.endContainer, range.endOffset);
    selection.current = { start, end: read(before.cloneContents()).length };
    return selection.current;
  }
  function setSelectionRange(start: number, end: number) {
    const root = editor.current;
    if (!root) return;
    const point = (offset: number): [Node, number] => {
      let index = 0;
      for (const node of root.childNodes) {
        const length = read(node).length;
        if (offset <= length) {
          if (node.nodeType === Node.TEXT_NODE) {
            if (
              offset === length &&
              node.nextSibling instanceof HTMLBRElement &&
              node.nextSibling.matches(trailingLine)
            )
              return [root, index + 1];
            return [node, offset];
          }
          return [root, index + (offset > 0 ? 1 : 0)];
        }
        offset -= length;
        index++;
      }
      return [root, root.childNodes.length];
    };
    const range = document.createRange();
    range.setStart(...point(start));
    range.setEnd(...point(end));
    const current = window.getSelection();
    current?.removeAllRanges();
    current?.addRange(range);
    selection.current = { start, end };
  }
  useImperativeHandle(ref, () => ({
    focus: () => editor.current?.focus(),
    get selectionStart() {
      return rememberSelection().start;
    },
    get selectionEnd() {
      return rememberSelection().end;
    },
    setSelectionRange,
  }));
  useLayoutEffect(() => {
    const root = editor.current!;
    const icons = JSON.stringify(references.map(({ id, title, iconUrl }) => [id, title, iconUrl]));
    if (composing.current || (read(root) === value && renderedIcons.current === icons)) return;
    const focused = root.contains(document.activeElement);
    const caret =
      pendingCaret.current === undefined
        ? rememberSelection()
        : { start: pendingCaret.current, end: pendingCaret.current };
    const restore = focused || pendingCaret.current !== undefined;
    const nodes = referenceSegments(value, references).map((part) => {
      if (typeof part === 'string') return document.createTextNode(part);
      const chip = document.createElement('span');
      chip.className = 'composer-reference';
      chip.contentEditable = 'false';
      chip.dataset.referenceId = part.id;
      const open = document.createElement('button');
      open.type = 'button';
      open.setAttribute('aria-label', t('desktop.referenceComposer.viewReference') + part.title);
      open.dataset.uiTooltip = part.sourceLabel + ' · ' + part.title;
      if (part.iconUrl) {
        const icon = document.createElement('img');
        icon.src = part.iconUrl;
        icon.alt = '';
        icon.className = 'chat-reference-icon';
        open.append(icon);
      }
      const title = document.createElement('span');
      title.textContent = part.title;
      open.append(title);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.dataset.remove = 'true';
      remove.textContent = '×';
      remove.setAttribute(
        'aria-label',
        t('desktop.referenceComposer.removeReference') + part.title,
      );
      chip.append(open, remove);
      return chip;
    });
    root.replaceChildren(...nodes);
    syncTrailingLine(root, value);
    renderedIcons.current = icons;
    if (restore) {
      root.focus();
      setSelectionRange(Math.min(caret.start, value.length), Math.min(caret.end, value.length));
    }
    pendingCaret.current = undefined;
  }, [value, references]);
  function finishComposition() {
    if (!composing.current) return;
    composing.current = false;
    onCompositionChange(false);
    changed();
  }
  function removeRange(start: number, end: number) {
    pendingCaret.current = start;
    onChange(value.slice(0, start) + value.slice(end), start);
  }
  function chipRange(chip: HTMLElement) {
    const before = document.createRange();
    before.selectNodeContents(editor.current!);
    before.setEndBefore(chip);
    const start = read(before.cloneContents()).length;
    return { start, end: start + read(chip).length };
  }
  function changed(caret?: number) {
    const root = editor.current!;
    // Native edits can leave a trailing BR to keep the last empty line editable.
    const last = root.lastChild;
    if (caret === undefined && last instanceof HTMLBRElement)
      last.dataset.composerTrailingLine = '';
    const value = read(root);
    syncTrailingLine(root, value);
    if (caret !== undefined) setSelectionRange(caret, caret);
    onChange(value, rememberSelection().end);
  }
  function insert(text: string) {
    const { start, end } = rememberSelection();
    const root = editor.current!;
    root.focus();
    setSelectionRange(start, end);
    const range = window.getSelection()!.getRangeAt(0);
    range.deleteContents();
    if (text) range.insertNode(document.createTextNode(text));
    root.normalize();
    changed(start + text.length);
  }
  return (
    <div
      ref={editor}
      className="reference-composer"
      role="textbox"
      aria-label={t('desktop.referenceComposer.messagePlaceholder', { agent: agentName })}
      aria-multiline="true"
      aria-disabled={disabled}
      data-empty={!value && !isComposing}
      data-hh-retain={isComposing ? 'true' : undefined}
      data-placeholder={placeholder}
      contentEditable={!disabled}
      suppressContentEditableWarning
      {...aria}
      onInput={() => {
        if (!composing.current) changed();
      }}
      onCompositionStart={() => {
        composing.current = true;
        onCompositionChange(true);
      }}
      onCompositionEnd={finishComposition}
      onFocus={(event) => {
        if (event.target !== event.currentTarget) return;
        setSelectionRange(selection.current.start, selection.current.end);
        onFocus();
      }}
      onBlur={() => {
        rememberSelection();
        finishComposition();
      }}
      onKeyUp={rememberSelection}
      onMouseUp={rememberSelection}
      onKeyDown={(event) => {
        if (disabled || composing.current || event.nativeEvent.isComposing || event.keyCode === 229)
          return;
        onKeyDown(event);
        if (event.defaultPrevented) return;
        const { start, end } = rememberSelection();
        if (event.key === 'Backspace' || event.key === 'Delete') {
          const chip = (event.target as HTMLElement).closest<HTMLElement>('[data-reference-id]');
          const range = chip
            ? chipRange(chip)
            : referenceDeleteRange(value, references, start, end, event.key === 'Backspace');
          if (range) {
            event.preventDefault();
            removeRange(range.start, range.end);
            return;
          }
        }
        if (
          start === end &&
          !event.shiftKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.ctrlKey &&
          (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
        ) {
          const range = referenceDeleteRange(
            value,
            references,
            start,
            end,
            event.key === 'ArrowLeft',
          );
          if (range) {
            event.preventDefault();
            const caret = event.key === 'ArrowLeft' ? range.start : range.end;
            setSelectionRange(caret, caret);
            return;
          }
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          insert('\n');
        }
      }}
      onPaste={(event) => {
        if (disabled) return;
        onPaste(event);
        if (!event.defaultPrevented) {
          event.preventDefault();
          insert(event.clipboardData.getData('text/plain'));
        }
      }}
      onCopy={(event) => {
        const { start, end } = rememberSelection();
        event.clipboardData.setData(
          'text/plain',
          referenceClipboardText(value.slice(start, end), references),
        );
        event.preventDefault();
      }}
      onCut={(event) => {
        const { start, end } = rememberSelection();
        event.clipboardData.setData(
          'text/plain',
          referenceClipboardText(value.slice(start, end), references),
        );
        event.preventDefault();
        if (!disabled) insert('');
      }}
      onMouseDown={(event) => {
        if ((event.target as HTMLElement).closest('[data-reference-id]')) event.preventDefault();
      }}
      onClick={(event) => {
        const target = event.target as HTMLElement;
        const chip = target.closest<HTMLElement>('[data-reference-id]');
        const reference = references.find((item) => item.id === chip?.dataset.referenceId);
        if (!reference) return;
        event.preventDefault();
        if (target.closest('[data-remove]')) {
          if (disabled) return;
          const range = chipRange(chip!);
          removeRange(range.start, range.end);
        } else onPreview(reference);
      }}
    />
  );
}
