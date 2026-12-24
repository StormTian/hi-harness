import { useResultToast } from '../../../ui/result-toast.js';
import { chatInlineImagePath, numberFootnoteIdentifiers } from '@hi-harness/client-sdk';
import type { ChatMessage } from '@hi-harness/contracts';
import type { FileScope } from '../../../host/native-channels.js';
import type { ImageSource } from '../../../host/chat-client.js';
import { desktopBridge, installedWindows, windowsRequest } from '../../../host/desktop-bridge.js';
import { desktopIdentity } from '../../../host/account-client.js';
import { t } from '../../../i18n/locale.js';
import Markdown, {
  defaultUrlTransform,
  type Components,
  type ExtraProps,
  type Options,
} from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import {
  Children,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import rehypeKatex from 'rehype-katex';
import remarkBreaks from 'remark-breaks';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import type {} from 'remark-parse';
import type { Plugin } from 'unified';
import type { Nodes, Root } from 'mdast';
import { attachmentImage, ChatImage } from '../chat-image.js';
import { Icon } from '../../../ui/components.js';

declare global {
  interface Window {
    __hhChatPetImport?: boolean;
  }
}

const windowsDrivePath = /^[A-Za-z]:\//;
// Markdown percent-encodes backslashes before the URL transform runs.
const windowsDriveHref = /^[a-z]:(?:\/|%5c|\\)/i;
const localPetImport = /^hiharness:\/\/pets\/import\?path=[^&#]+$/;

const MarkdownLink = createContext(false);
const InlineImages = createContext<ReadonlyMap<string, ImageSource> | undefined>(undefined);

function imageTarget(url: string) {
  try {
    const target = decodeURIComponent(/^file:\/\//i.test(url) ? new URL(url).href : url);
    return /[\x00-\x1f\x7f]/.test(target) ||
      target.startsWith('//') ||
      target.startsWith('/v1/chat/')
      ? ''
      : target;
  } catch {
    return '';
  }
}

function documentImage(path: string): ImageSource | undefined {
  if (!path.startsWith('/') && !windowsDrivePath.test(path)) return;
  return path.includes('/.hh-attachments/') ? attachmentImage({ path }) : { filePath: path };
}

function htmlOptions(preview: boolean): NonNullable<Options['remarkRehypeOptions']> {
  return {
    handlers: {
      html(_state, node) {
        // CommonMark can put a standalone <br> and the following lines in one HTML block.
        const value: string = node.value;
        const parts = value.split(/^([ \t]*<br\s*\/?>[ \t]*)(?=\r?$)/im);
        if (parts.length === 1 || parts[0] !== '') return preview ? [] : { type: 'text', value };
        return parts.map((part, index) =>
          index % 2
            ? { type: 'element', tagName: 'br', properties: {}, children: [] }
            : { type: 'text', value: part },
        );
      },
    },
  };
}

const normalizeMath: Plugin<[string], Root> = function (source) {
  remarkMath.call(this);
  const text = this.data('micromarkExtensions')?.at(-1)?.text;
  const mathText = text?.[36];
  const amount = /\$\d+(?:[.,]\d+)*/y;
  const priceContext = /\s+(?:\*\*|[^\s+\-*/^=<>:×÷\\])|[–—]|-\$|[,.](?!\d)/y;
  if (text && mathText && !Array.isArray(mathText)) {
    text[36] = {
      ...mathText,
      tokenize(effects, ok, nok) {
        const start = this.now().offset;
        amount.lastIndex = start;
        if (!amount.test(source)) return mathText.tokenize.call(this, effects, ok, nok);

        // Chinese prose can run directly into the next formula without a space.
        // End the price here so its dollar cannot pair with that formula's opener.
        if (/[\p{Script=Han}，。、：；！？]/u.test(source[amount.lastIndex] ?? '')) {
          return nok;
        }
        priceContext.lastIndex = amount.lastIndex;
        if (!priceContext.test(source)) return mathText.tokenize.call(this, effects, ok, nok);

        // Let remark-math find the matching delimiter. Roll back a price match
        // if that delimiter belongs to another price, formula or literal text.
        return mathText.tokenize.call(
          this,
          effects,
          (code) => {
            const end = this.now().offset;
            const beforeClose = source.slice(start + 1, end - 1);
            const afterClose = source[end] ?? '';
            const atOpeningBoundary = /[\s\p{Ps}\p{Pi}*_~]$/u.test(beforeClose);
            const opensAnotherSpan =
              /\d/.test(afterClose) || (atOpeningBoundary && /\S/.test(afterClose));
            const hasCodeOrEscape =
              beforeClose.includes('`') || /(?:^|[^\\])(?:\\\\)*\\$/.test(beforeClose);
            return opensAnotherSpan || hasCodeOrEscape ? nok(code) : ok(code);
          },
          nok,
        );
      },
    };
  }
  function visit(node: Nodes) {
    // Keep fenced examples literal even when rehype-katex is active.
    if (node.type === 'code' && node.lang === 'math') node.lang = null;
    if (node.type === 'inlineMath' && source.startsWith('$$', node.position?.start.offset)) {
      node.data = { ...node.data, hProperties: { className: ['math-display'] } };
    }
    if ('children' in node) node.children.forEach(visit);
  }
  return visit;
};

const previewOptions = htmlOptions(true);
const messageOptions = htmlOptions(false);

/** Text-only Markdown preview, safe to place inside a conversation button. */
export const MessagePreview = memo(function MessagePreview({ text }: { text: string }) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm, remarkCjkFriendly]}
      remarkRehypeOptions={{ ...previewOptions, footnoteLabel: t('desktop.markdown.footnotes') }}
      allowedElements={['img', 'br']}
      unwrapDisallowed
      skipHtml
      components={{
        img: ({ alt }) => alt || t('desktop.markdown.image'),
        br: () => ' ',
      }}
    >
      {text}
    </Markdown>
  );
});

export type MessageLink =
  | { title: string; webUrl: string }
  | { title: string; messageId: string; offset: number; path: string };

function fileLinkPath(href: string) {
  if (!href || /^[?#]/.test(href) || href.startsWith('//')) return;
  try {
    let value = href.split(/[?#]/, 1)[0]!;
    if (/^file:/i.test(value)) {
      if (!/^file:\/\/(?:localhost)?\/(?!\/)/i.test(value)) return;
      value = new URL(value).pathname.replace(/^\/([A-Za-z]:\/)/, '$1');
    } else if (!windowsDriveHref.test(value) && /^[a-z][a-z0-9+.-]*:/i.test(value)) return;
    const decoded = decodeURIComponent(value);
    const path = windowsDriveHref.test(value) ? decoded.replaceAll('\\', '/') : decoded;
    if (!path || path.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(path)) return;
    return path;
  } catch {
    // Malformed destinations remain plain text.
    return;
  }
}

export function FileReference({
  path,
  children,
  fileScope,
  onPreview,
}: {
  path: string;
  children: ReactNode;
  onPreview?: () => void;
  fileScope?: FileScope | { attachmentId: string } | undefined;
}) {
  const native = typeof window !== 'undefined' && Boolean(desktopBridge());
  const { showToast, toast } = useResultToast();
  async function activate() {
    try {
      const { activateFileReference } = await import('../../../host/native-channels.js');
      const result = await activateFileReference(path, fileScope);
      if (result === 'copied') showToast(t('desktop.markdown.pathCopied'));
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      showToast(
        code === 'not_found'
          ? t('desktop.markdown.fileMissing')
          : native || installedWindows()
            ? t('desktop.markdown.revealFailed')
            : t('desktop.markdown.copyPathFailed'),
        'danger',
      );
    }
  }
  const absolute = path.startsWith('/') || windowsDrivePath.test(path);
  const action = onPreview
    ? t('desktop.artifacts.previewAction')
    : installedWindows()
      ? t('desktop.markdown.revealInExplorer')
      : native
        ? t('desktop.markdown.revealInFinder')
        : t('desktop.markdown.copyPath');
  return (
    <span>
      <button
        type="button"
        className="markdown-file-link"
        data-file-path={absolute ? path : undefined}
        data-attachment-id={
          fileScope && 'attachmentId' in fileScope ? fileScope.attachmentId : undefined
        }
        data-ui-tooltip={`${action}：${path}`}
        aria-label={`${action}：${path}`}
        onClick={onPreview ?? (() => void activate())}
      >
        <Icon name="file" />
        <span className="markdown-file-link-label">{children}</span>
      </button>
      {!native && !onPreview && (
        <>
          {' '}
          <code>{path}</code>
        </>
      )}
      {toast}
      {native && absolute && fileScope && 'conversationId' in fileScope && (
        <button
          type="button"
          className="markdown-file-download"
          aria-label={t('desktop.markdown.downloadTitle', { name: String(path) })}
          onClick={() =>
            void import('../../../host/native-channels.js').then(({ downloadAuthorizedFile }) =>
              downloadAuthorizedFile(fileScope, path).catch(() =>
                showToast(t('desktop.markdown.downloadFailed'), 'danger'),
              ),
            )
          }
        >
          {t('desktop.markdown.download')}
        </button>
      )}
    </span>
  );
}

function observeTableWidth(viewport: HTMLDivElement | null) {
  if (!viewport) return;
  const table = viewport.firstElementChild!;
  const observer = new ResizeObserver(() => {
    // WebKit can retain the scroll offset when an overflowing table starts to fit.
    // Keep the overflow style stable so measuring the table cannot resize its container.
    if (viewport.scrollLeft !== 0 && viewport.scrollWidth <= viewport.clientWidth)
      viewport.scrollLeft = 0;
  });
  observer.observe(viewport);
  observer.observe(table);
  return () => observer.disconnect();
}

function MermaidDiagram({ source, children }: { source: string; children: ReactNode }) {
  const [image, setImage] = useState<string>();
  useEffect(() => {
    let active = true;
    void import('./mermaid.js')
      .then(({ renderDiagram }) => {
        if (active) setImage(renderDiagram(source));
      })
      .catch(() => {
        // Invalid or unsupported syntax and failed chunk loads keep the original code.
      });
    return () => {
      active = false;
    };
  }, [source]);
  return (
    <div className="mermaid-diagram">
      {image ? (
        <img src={image} alt={source} onError={() => setImage(undefined)} />
      ) : (
        <pre>{children}</pre>
      )}
    </div>
  );
}

type CodeElement = ReactElement<{ className?: string; children?: ReactNode }, 'code'>;

function findCodeElement(children: ReactNode): CodeElement | undefined {
  let found: CodeElement | undefined;
  Children.forEach(children, (child) => {
    if (found || !isValidElement(child)) return;
    if (child.type === 'code') found = child as CodeElement;
  });
  return found;
}

function textOfChildren(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOfChildren).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOfChildren(node.props.children);
  return '';
}

function languageOf(className: unknown): string | undefined {
  return typeof className === 'string' ? /(?:^|\s)language-(\S+)/.exec(className)?.[1] : undefined;
}

const CodeBlockPre = memo(function CodeBlockPre({
  children,
  node,
}: ExtraProps & { children?: ReactNode }) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (copyState === 'idle') return;
    const timer = setTimeout(() => setCopyState('idle'), 1800);
    return () => clearTimeout(timer);
  }, [copyState]);
  const code = findCodeElement(children);
  const language = languageOf(code?.props.className);
  const diagram =
    language?.toLowerCase() === 'mermaid' ? textOfChildren(code?.props.children) : undefined;
  // CommonMark accepts an unfinished fence. A closed block spans an extra line
  // beyond its code (which includes a final newline), ending after the delimiter.
  const position = node?.position;
  const closed =
    diagram &&
    position &&
    position.end.column > 1 &&
    position.end.line - position.start.line === diagram.split(/\r\n?|\n/).length;
  const copyLabel =
    copyState === 'copied'
      ? t('desktop.markdown.codeCopied')
      : copyState === 'failed'
        ? t('desktop.markdown.copyCodeFailed')
        : t('desktop.markdown.copyCode');
  async function copySource() {
    if (!code) return;
    const text = diagram ?? textOfChildren(code.props.children);
    try {
      const bridge = desktopBridge();
      if (bridge)
        await bridge.postMessage({
          method: 'copyText',
          text,
          identity: desktopIdentity(),
        });
      else await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }
  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-block-language">{language ?? 'text'}</span>
        <button type="button" className="code-block-copy" onClick={() => void copySource()}>
          <Icon name="copy" />
          {copyLabel}
        </button>
      </div>
      {diagram && closed ? (
        <MermaidDiagram source={diagram} key={diagram}>
          {children}
        </MermaidDiagram>
      ) : (
        <pre>{children}</pre>
      )}
    </div>
  );
});

function componentsFor(
  fileScope: FileScope | undefined,
  chatPetImport: boolean,
  footnotePrefix: string,
  messageId: string | undefined,
  onPreview: ((link: MessageLink) => void) | undefined,
  renderImage?: (src: string, alt: string) => ReactNode,
): Components {
  const components: Components = {
    h2({ node: _node, id, ...props }) {
      return <h2 {...props} id={id === 'footnote-label' ? footnotePrefix + 'label' : id} />;
    },
    a({ node, href, children, title, ...props }) {
      const footnoteRef = node?.properties.dataFootnoteRef === true;
      if (href && (footnoteRef || node?.properties.dataFootnoteBackref === '')) {
        return (
          <a
            {...props}
            href={href}
            aria-describedby={footnoteRef ? footnotePrefix + 'label' : undefined}
            onClick={(event) => {
              // The desktop host uses the URL hash to select pages.
              event.preventDefault();
              const target = event.currentTarget.ownerDocument.getElementById(href.slice(1));
              if (target) {
                if (footnoteRef) target.tabIndex = -1;
                target.focus({ preventScroll: true });
                target.scrollIntoView({ block: 'nearest' });
              }
            }}
          >
            {children}
          </a>
        );
      }
      const label = <MarkdownLink.Provider value={true}>{children}</MarkdownLink.Provider>;
      if (chatPetImport && href && localPetImport.test(href)) {
        if (installedWindows())
          return (
            <a
              href={href}
              onClick={(event) => {
                event.preventDefault();
                void windowsRequest('openLocalPetLink', href).catch(() => {});
              }}
            >
              {label}
            </a>
          );
        return <a href={href}>{label}</a>;
      }
      const offset = node?.position?.start.offset;
      if (href && messageId && onPreview && offset !== undefined) {
        const path = fileLinkPath(href);
        if (path) {
          const name = path.split('/').pop() || path;
          return (
            <FileReference
              path={path}
              fileScope={fileScope}
              onPreview={() => onPreview({ title: name, path, messageId, offset })}
            >
              {label}
            </FileReference>
          );
        }
      }
      if (href && (href.startsWith('/') || windowsDriveHref.test(href))) {
        const path = fileLinkPath(href);
        return path ? (
          <FileReference path={path} fileScope={fileScope}>
            {label}
          </FileReference>
        ) : (
          <>{children}</>
        );
      }
      let url: URL;
      try {
        url = new URL(href ?? '');
      } catch {
        return <>{children}</>;
      }
      if (url.username || url.password) return <>{children}</>;
      return url.protocol === 'http:' || url.protocol === 'https:' ? (
        <a
          href={url.href}
          data-ui-tooltip={title ?? url.href}
          rel="noreferrer"
          onClick={
            onPreview
              ? (event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                  event.preventDefault();
                  onPreview({ title: textOfChildren(children) || url.hostname, webUrl: url.href });
                }
              : undefined
          }
        >
          {label}
        </a>
      ) : (
        <>{children}</>
      );
    },
    img: function MarkdownImage({ src, alt }) {
      const linked = useContext(MarkdownLink);
      const images = useContext(InlineImages);
      if (renderImage) return <>{renderImage(src ?? '', alt ?? '')}</>;
      const image = images ? images.get(src ?? '') : documentImage(imageTarget(src ?? ''));
      return image ? (
        <ChatImage linked={linked} image={image} name={alt || t('desktop.markdown.image')} />
      ) : (
        <>{alt}</>
      );
    },
    table: ({ children }) => (
      <div className="markdown-table" ref={observeTableWidth}>
        <table>{children}</table>
      </div>
    ),
    pre: CodeBlockPre,
  };
  return components;
}

export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  conversationId,
  artifactId,
  runId,
  imageSource,
  assistantMessage = false,
  messageId,
  onPreview,
  renderImage,
}: {
  text: string;
  conversationId?: string | undefined;
  artifactId?: string | undefined;
  runId?: string | undefined;
  imageSource?:
    | {
        conversationId: string;
        messageId: string;
        images: NonNullable<ChatMessage['inlineFileImages']>;
      }
    | undefined;
  assistantMessage?: boolean;
  messageId?: string | undefined;
  onPreview?: (link: MessageLink) => void;
  renderImage?: ((src: string, alt: string) => ReactNode) | undefined;
}) {
  const chatPetImport =
    assistantMessage && typeof window !== 'undefined' && window.__hhChatPetImport === true;
  const plugins: NonNullable<Options['remarkPlugins']> = [remarkGfm, remarkCjkFriendly];
  if (assistantMessage && text.includes('\n')) plugins.push(remarkBreaks);
  const hasMath = text.includes('$');
  if (hasMath) plugins.push([normalizeMath, text]);
  if (text.includes('[^')) plugins.push(numberFootnoteIdentifiers);
  const footnotePrefix = useId() + '-';
  const images = assistantMessage ? new Map<string, ImageSource>() : undefined;
  if (images && imageSource) {
    for (const { url, index } of imageSource.images) {
      const target = imageTarget(url);
      if (target)
        images.set(target, {
          route: chatInlineImagePath(imageSource.conversationId, imageSource.messageId, index),
          ...((target.startsWith('/') || windowsDrivePath.test(target)) && { filePath: target }),
        });
    }
  }
  // A new renderer is a new React component type and would remount images on every refresh.
  const components = useMemo(
    () =>
      componentsFor(
        conversationId && messageId
          ? { conversationId, messageId }
          : conversationId && artifactId
            ? { conversationId, artifactId }
            : conversationId && runId
              ? { conversationId, runId }
              : undefined,
        chatPetImport,
        footnotePrefix,
        messageId,
        onPreview,
        renderImage,
      ),
    [
      conversationId,
      artifactId,
      runId,
      chatPetImport,
      footnotePrefix,
      messageId,
      onPreview,
      renderImage,
    ],
  );
  return (
    <InlineImages.Provider value={images}>
      <div className="message-markdown">
        <Markdown
          remarkPlugins={plugins}
          rehypePlugins={
            hasMath
              ? [[rehypeKatex, { strict: false, trust: false, maxSize: 20 }], rehypeHighlight]
              : [rehypeHighlight]
          }
          remarkRehypeOptions={{
            ...messageOptions,
            clobberPrefix: footnotePrefix,
            footnoteLabel: t('desktop.markdown.footnotes'),
            footnoteBackLabel: (index, occurrence) =>
              t('desktop.markdown.backToFootnote', {
                reference: occurrence > 1 ? index + 1 + '-' + occurrence : index + 1,
              }),
          }}
          urlTransform={(url, key) => {
            // Only the custom image component consumes this key. Prose cannot supply a read route.
            if (key === 'src' && images) return imageTarget(url);
            if (onPreview && key === 'href' && /^file:\/\//i.test(url)) return url;
            return (chatPetImport && key === 'href' && localPetImport.test(url)) ||
              windowsDriveHref.test(url)
              ? url
              : defaultUrlTransform(url);
          }}
          components={components}
        >
          {text}
        </Markdown>
      </div>
    </InlineImages.Provider>
  );
});
