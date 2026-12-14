import { useResultToast } from '../../../ui/result-toast.js';
import { desktopBridge, installedWindows, windowsRequest } from '../../../host/desktop-bridge.js';
import { t } from '../../../i18n/locale.js';
import Markdown, { defaultUrlTransform, type Components, type Options } from 'react-markdown';
import { createContext, memo, useContext, useId, useMemo, type ReactNode } from 'react';
import remarkGfm from 'remark-gfm';
import type { Nodes, Root } from 'mdast';
import { ChatImage } from '../attachments.js';
import { Icon } from '../../../ui/components.js';

declare global {
  interface Window {
    __hhChatPetImport?: boolean;
  }
}

const windowsDrivePath = /^[A-Za-z]:\//;
const localPetImport = /^hiharness:\/\/pets\/import\?path=[^&#]+$/;

const MarkdownLink = createContext(false);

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

// GFM appends "-2", "-3", etc. to repeated reference IDs. Use numeric labels internally
// so a user label such as "a-2" cannot collide with the second reference to "a".
function numberFootnoteIdentifiers() {
  return (tree: Root) => {
    const ids = new Map<string, string>();
    function numberReferences(node: Nodes) {
      if (node.type === 'footnoteDefinition' || node.type === 'footnoteReference') {
        const label = node.identifier;
        if (!ids.has(label)) ids.set(label, String(ids.size + 1));
        node.identifier = ids.get(label)!;
      }
      if ('children' in node) node.children.forEach(numberReferences);
    }
    numberReferences(tree);
  };
}

const previewOptions = htmlOptions(true);
const messageOptions = htmlOptions(false);

/** Text-only Markdown preview, safe to place inside a conversation button. */
export const MessagePreview = memo(function MessagePreview({ text }: { text: string }) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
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

function FileReference({
  path,
  children,
  conversationId,
}: {
  path: string;
  children: ReactNode;
  conversationId?: string | undefined;
}) {
  const native = typeof window !== 'undefined' && Boolean(desktopBridge());
  const { showToast, toast } = useResultToast();
  async function activate() {
    try {
      const { activateFileReference } = await import('../../../host/native-channels.js');
      const result = await activateFileReference(path, conversationId);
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
  const action = installedWindows()
    ? t('desktop.markdown.revealInExplorer')
    : native
      ? t('desktop.markdown.revealInFinder')
      : t('desktop.markdown.copyPath');
  return (
    <span>
      <button
        type="button"
        className="markdown-file-link"
        data-file-path={path}
        data-ui-tooltip={`${action}：${path}`}
        aria-label={`${action}：${path}`}
        onClick={() => void activate()}
      >
        <Icon name="file" />
        <span className="markdown-file-link-label">{children}</span>
      </button>
      {!native && (
        <>
          {' '}
          <code>{path}</code>
        </>
      )}
      {toast}
      {native && conversationId && (
        <button
          type="button"
          className="markdown-file-download"
          aria-label={t('desktop.markdown.downloadTitle', { name: String(path) })}
          onClick={() =>
            void import('../../../host/native-channels.js').then(({ downloadAuthorizedFile }) =>
              downloadAuthorizedFile(conversationId, path).catch(() =>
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

function componentsFor(
  conversationId: string | undefined,
  assistantMessage: boolean,
  chatPetImport: boolean,
  footnotePrefix: string,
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
      if (
        href &&
        ((href.startsWith('/') && !href.startsWith('//')) || windowsDrivePath.test(href))
      ) {
        try {
          const path = decodeURIComponent(href);
          if (!path.startsWith('//') && !/[\u0000-\u001f\u007f]/.test(path))
            return (
              <FileReference key={path} path={path} conversationId={conversationId}>
                {label}
              </FileReference>
            );
        } catch {
          // A malformed URL is rendered as text, like other unsupported links.
        }
        return <>{children}</>;
      }
      let url: URL;
      try {
        url = new URL(href ?? '');
      } catch {
        return <>{children}</>;
      }
      return url.protocol === 'http:' || url.protocol === 'https:' ? (
        <a href={url.href} data-ui-tooltip={title} rel="noreferrer">
          {label}
        </a>
      ) : (
        <>{children}</>
      );
    },
    img: function MarkdownImage({ src, alt }) {
      const linked = useContext(MarkdownLink);
      if (renderImage) return <>{renderImage(src ?? '', alt ?? '')}</>;
      if (src && ((src.startsWith('/') && !src.startsWith('//')) || windowsDrivePath.test(src))) {
        try {
          return (
            <ChatImage
              key={src}
              linked={linked}
              path={decodeURIComponent(src)}
              name={alt || t('desktop.markdown.image')}
              conversationId={conversationId}
              messageImage={assistantMessage}
            />
          );
        } catch {
          return <>{alt}</>;
        }
      }
      return <>{alt}</>;
    },
    table: ({ children }) => (
      <div className="markdown-table" ref={observeTableWidth}>
        <table>{children}</table>
      </div>
    ),
  };
  return components;
}

export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  conversationId,
  assistantMessage = false,
  renderImage,
}: {
  text: string;
  conversationId?: string | undefined;
  assistantMessage?: boolean;
  renderImage?: ((src: string, alt: string) => ReactNode) | undefined;
}) {
  const chatPetImport =
    assistantMessage && typeof window !== 'undefined' && window.__hhChatPetImport === true;
  const footnotePrefix = useId() + '-';
  // A new renderer is a new React component type and would remount images on every refresh.
  const components = useMemo(
    () =>
      componentsFor(conversationId, assistantMessage, chatPetImport, footnotePrefix, renderImage),
    [conversationId, assistantMessage, chatPetImport, footnotePrefix, renderImage],
  );
  return (
    <div className="message-markdown">
      <Markdown
        remarkPlugins={text.includes('[^') ? [remarkGfm, numberFootnoteIdentifiers] : [remarkGfm]}
        remarkRehypeOptions={{
          ...messageOptions,
          clobberPrefix: footnotePrefix,
          footnoteLabel: t('desktop.markdown.footnotes'),
          footnoteBackLabel: (index, occurrence) =>
            t('desktop.markdown.backToFootnote', {
              reference: occurrence > 1 ? index + 1 + '-' + occurrence : index + 1,
            }),
        }}
        urlTransform={(url, key) =>
          (chatPetImport && key === 'href' && localPetImport.test(url)) ||
          windowsDrivePath.test(url)
            ? url
            : defaultUrlTransform(url)
        }
        components={components}
      >
        {text}
      </Markdown>
    </div>
  );
});

// Only attachment lines produced by the composer are Markdown in user messages.
// Preserve all other text, including literal formatting and quoted instructions.
export function UserMessage({ text }: { text: string }) {
  const lines = text.split(/(\n)/);
  return (
    <>
      {lines.map((line, index) => {
        const match = /^(!?)\[((?:\\.|[^\]\\])*)\]\(<((?:\/|[A-Za-z]:\/)[^>\r\n]+)>\)$/.exec(line);
        if (!match || !match[3]!.includes('/.hh-attachments/')) return line;
        // Stored attachment labels escape only brackets and backslashes. Render their literal name.
        const name = match[2]!.replace(/\\([\[\]\\])/g, '$1');
        const label = name.replace(/[!-/:-@\[-`{-~]/g, '\\$&');
        return (
          <MessageMarkdown key={index} text={match[1] + '[' + label + '](<' + match[3] + '>)'} />
        );
      })}
    </>
  );
}
