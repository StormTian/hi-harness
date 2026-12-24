import { createContext, memo, useContext, useId, useMemo, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkCjkFriendly from 'remark-cjk-friendly/parseOnly';
import remarkGfm from 'remark-gfm';
import {
  chatInlineImagePath,
  isChatInlineImagePath,
  numberFootnoteIdentifiers,
  splitChatInlineImages,
} from '@hi-harness/client-sdk';
import { View } from '../rn.js';
import { useCopy, useTheme } from '../theme/index.js';
import { Label } from './base.js';

export function CodeBlock({ text }: { text: string }) {
  const { colors: c } = useTheme();
  return (
    <View style={{ padding: 12, borderRadius: 10, backgroundColor: c.inputBackground }}>
      <Label selectable variant="mono">
        {text}
      </Label>
    </View>
  );
}

export interface InlineImageSource {
  conversationId: string;
  messageId: string;
  render: (path: string, alt: string) => ReactNode;
}

const Images = createContext<InlineImageSource | undefined>(undefined);
function componentsFor(prefix: string): Components {
  return {
    h2: ({ node: _node, id, ...props }) => (
      <h2 {...props} id={id === 'footnote-label' ? prefix + 'label' : id} />
    ),
    img: function InlineImage({ src, alt }) {
      const images = useContext(Images);
      const t = useCopy();
      const name = alt || t('图片', 'Image');
      if (!images || !src || !isChatInlineImagePath(src)) return name;
      const index = Number(src.slice(src.lastIndexOf('/') + 1));
      return src === chatInlineImagePath(images.conversationId, images.messageId, index)
        ? images.render(src, name)
        : name;
    },
    a({ href, children, node, title, ...props }) {
      if (
        href?.startsWith('#') &&
        (node?.properties.dataFootnoteRef || node?.properties.dataFootnoteBackref === '')
      )
        return (
          <a
            {...props}
            href={href}
            aria-describedby={node?.properties.dataFootnoteRef ? prefix + 'label' : undefined}
            onClick={(event) => {
              event.preventDefault();
              const target = document.getElementById(href.slice(1));
              if (target) {
                target.tabIndex = -1;
                target.focus({ preventScroll: true });
                target.scrollIntoView({ block: 'nearest' });
              }
            }}
          >
            {children}
          </a>
        );
      if (!href || !/^https?:\/\/[^\s@\\/?#]+(?:[/?#][^\s\\]*)?$/i.test(href)) return children;
      return (
        <a href={href} title={title} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      );
    },
    table: ({ children }) => (
      <div className="chat-table">
        <table>{children}</table>
      </div>
    ),
  };
}

export function MarkdownView({
  source,
  inlineImages,
}: {
  source: string;
  inlineImages?: InlineImageSource | undefined;
}) {
  return (
    <Images.Provider value={inlineImages}>
      <MarkdownBody source={source} />
    </Images.Provider>
  );
}

// The image callbacks change on each chat update. Reparse only replies whose text changed.
const MarkdownBody = memo(function MarkdownBody({ source }: { source: string }) {
  const t = useCopy();
  const prefix = useId() + '-';
  const components = useMemo(() => componentsFor(prefix), [prefix]);
  return (
    <div className="chat-markdown">
      <Markdown
        remarkPlugins={[remarkGfm, remarkCjkFriendly, remarkBreaks, numberFootnoteIdentifiers]}
        remarkRehypeOptions={{
          clobberPrefix: prefix,
          footnoteLabel: t('脚注', 'Footnotes'),
          footnoteBackLabel: (index, occurrence) =>
            t('返回脚注引用 ', 'Back to reference ') +
            (index + 1) +
            (occurrence > 1 ? '-' + occurrence : ''),
          handlers: {
            html: (_, { value }) => {
              // CommonMark groups a standalone break and the following lines as one HTML block.
              const parts = value.split(/^([ \t]*<br[ \t]*\/?>[ \t]*)(?=\r?$)/im);
              if (parts[0] !== '') return { type: 'text', value };
              return parts.map((part: string, index: number) =>
                index % 2
                  ? { type: 'element', tagName: 'br', properties: {}, children: [] }
                  : { type: 'text', value: part },
              );
            },
            // A streamed image with no closing parenthesis is still a text node.
            text: (_, { value }) => ({
              type: 'text',
              value: value.includes('![')
                ? splitChatInlineImages(value)
                    .map((part) => (part.kind === 'text' ? part.text : part.alt))
                    .join('')
                : value,
            }),
          },
        }}
        components={components}
      >
        {source}
      </Markdown>
    </div>
  );
});
