import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Alert, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useTheme } from '../theme/theme';
import { useLocale } from '../i18n/locale';
import { MobileIcon } from './Icon';
import {
  parseMarkdownDocument,
  sameBlock,
  tableColumns,
  tokenizeInline,
  type MarkdownBlock,
} from './markdown';

export { parseMarkdownBlocks } from './markdown';

function HorizontalContent({ children }: { children: ReactNode }) {
  const { theme } = useTheme();
  const [width, setWidth] = useState(0);
  const [content, setContent] = useState(0);
  const [atEnd, setAtEnd] = useState(false);
  useEffect(() => setAtEnd(false), [content, width]);
  const overflow = width > 0 && content > width + 1;
  return (
    <View style={styles.viewport}>
      <ScrollView
        horizontal
        directionalLockEnabled
        alwaysBounceHorizontal={false}
        nestedScrollEnabled
        scrollEnabled={overflow}
        showsHorizontalScrollIndicator={overflow}
        onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
        onContentSizeChange={(w) => setContent(w)}
        scrollEventThrottle={64}
        onScroll={(e) => setAtEnd(e.nativeEvent.contentOffset.x + width >= content - 2)}
      >
        {children}
      </ScrollView>
      {overflow && !atEnd && (
        <View
          pointerEvents="none"
          style={[styles.more, { backgroundColor: theme.colors.surfaceSubtle }]}
        >
          <MobileIcon name="chevron-right" color={theme.colors.inkMuted} size={14} />
        </View>
      )}
    </View>
  );
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const { theme, monoFamily } = useTheme();
  const { t } = useLocale();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = () => {
    void Clipboard.setStringAsync(code).then(
      (ok) => (ok ? setCopied(true) : Alert.alert(t('chat.copyFailed'))),
      () => Alert.alert(t('chat.copyFailed')),
    );
  };

  return (
    <View
      style={[
        styles.codeBox,
        {
          backgroundColor: theme.colors.surfaceSubtle,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={[styles.codeHeader, { borderBottomColor: theme.colors.border }]}>
        <Text
          numberOfLines={1}
          style={[styles.codeLang, { color: theme.colors.inkMuted, fontFamily: monoFamily }]}
        >
          {language || 'code'}
        </Text>
        <Pressable
          onPress={handleCopy}
          style={styles.copyCodeBtn}
          accessibilityRole="button"
          accessibilityLabel={t('chat.sheet.copyText')}
        >
          <MobileIcon
            name={copied ? 'check' : 'copy'}
            size={14}
            color={copied ? theme.colors.success : theme.colors.inkMuted}
          />
          {copied ? (
            <Text style={[styles.copiedLabel, { color: theme.colors.success }]}>
              {t('chat.copied')}
            </Text>
          ) : null}
        </Pressable>
      </View>
      <HorizontalContent>
        <Text
          selectable
          style={[styles.codeText, { color: theme.colors.ink, fontFamily: monoFamily }]}
        >
          {code}
        </Text>
      </HorizontalContent>
    </View>
  );
}

type InlineRenderer = (
  text: string,
  color: string,
  size: number,
  height: number,
  strong?: boolean,
  align?: 'left' | 'center' | 'right',
) => ReactNode;

function TableBlock({
  block,
  renderInline,
}: {
  block: Extract<MarkdownBlock, { type: 'table' }>;
  renderInline: InlineRenderer;
}) {
  const { theme } = useTheme();
  const [width, setWidth] = useState(0);
  const widths = useMemo(() => tableColumns(block.headers, block.rows, width), [block, width]);
  return (
    <View
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      style={[styles.table, { borderColor: theme.colors.border }]}
    >
      <HorizontalContent>
        <View>
          {[block.headers, ...block.rows].map((row, i) => (
            <View
              key={i}
              style={[
                styles.tableRow,
                i === 0 && { backgroundColor: theme.colors.surfaceSubtle },
                i > 0 && {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                },
              ]}
            >
              {row.map((cell, j) => (
                <View
                  key={j}
                  style={[
                    styles.cell,
                    { width: widths[j] },
                    j > 0 && {
                      borderLeftColor: theme.colors.border,
                      borderLeftWidth: StyleSheet.hairlineWidth,
                    },
                  ]}
                >
                  {renderInline(
                    cell,
                    i === 0 ? theme.colors.inkStrong : theme.colors.ink,
                    14,
                    21,
                    i === 0,
                    block.align[j] ?? undefined,
                  )}
                </View>
              ))}
            </View>
          ))}
        </View>
      </HorizontalContent>
    </View>
  );
}

interface MarkdownProps {
  content: string;
  compact?: boolean;
  renderImages?: (text: string, renderText: (part: string) => ReactNode) => ReactNode;
  onFile?: ((path: string) => boolean) | undefined;
  onLongPress?: (() => void) | undefined;
}

export function MarkdownView({ content, compact = false, ...props }: MarkdownProps) {
  const { blocks, links } = useMemo(() => parseMarkdownDocument(content), [content]);
  return (
    <View style={[styles.container, compact && styles.compactContainer]}>
      {blocks.map((block, index) => (
        <Block key={index} block={block} links={links} {...props} />
      ))}
    </View>
  );
}

type BlockProps = Omit<MarkdownProps, 'content' | 'compact'> & {
  block: MarkdownBlock;
  links: ReturnType<typeof parseMarkdownDocument>['links'];
};
const Block = memo(
  function Block({ block, ...props }: BlockProps) {
    const { renderImages, onFile, onLongPress } = props;
    const { theme, editorialSerifFamily, monoFamily } = useTheme();
    const { language, t } = useLocale();
    const useSerifHeading = language === 'en';
    const openFile = (path: string, filename: string) => {
      if (onFile?.(path)) return;
      Alert.alert(filename, t('chat.fileOnHost') + '\n\n' + path, [
        { text: t('common.cancel'), style: 'cancel' },
        {
          text: t('chat.copyPath'),
          onPress: () =>
            void Clipboard.setStringAsync(path).catch(() => Alert.alert(t('chat.copyFailed'))),
        },
      ]);
    };
    const renderText = (
      text: string,
      baseColor: string,
      fontSize = 15,
      lineHeight = 23,
      strong = false,
      textAlign?: 'left' | 'center' | 'right',
    ) => {
      const renderTokens = (tokens: ReturnType<typeof tokenizeInline>): ReactNode =>
        tokens.map((tok, index) => {
          if ('children' in tok) {
            const style =
              tok.kind === 'bold'
                ? { fontWeight: '600' as const, color: theme.colors.inkStrong }
                : tok.kind === 'italic'
                  ? { fontStyle: 'italic' as const }
                  : { textDecorationLine: 'line-through' as const };
            return (
              <Text key={index} style={style}>
                {renderTokens(tok.children)}
              </Text>
            );
          }
          if (tok.kind === 'code') {
            return (
              <Text
                key={index}
                style={{
                  fontFamily: monoFamily,
                  fontSize: Math.max(12, fontSize - 2),
                  backgroundColor: theme.colors.surfaceSubtle,
                  color: theme.colors.inkStrong,
                }}
              >
                {tok.value}
              </Text>
            );
          }
          if (tok.kind === 'file') {
            const first = tok.label[0];
            const redundant =
              tok.label.length === 1 &&
              first?.kind === 'text' &&
              (first.value === tok.filename || first.value === tok.path);
            return (
              <Text
                key={index}
                accessibilityRole="button"
                onPress={() => openFile(tok.path, tok.filename)}
                style={{
                  color: theme.colors.calloutBar,
                  fontWeight: '500',
                  textDecorationLine: 'underline',
                }}
              >
                {tok.label.length && !redundant ? <>{renderTokens(tok.label)} · </> : null}
                {tok.filename}
              </Text>
            );
          }
          if (tok.kind === 'link') {
            return (
              <Text
                key={index}
                style={{ color: theme.colors.calloutBar, textDecorationLine: 'underline' }}
                onPress={() => {
                  void Linking.openURL(tok.url).catch(() => {});
                }}
              >
                {renderTokens(tok.label)}
              </Text>
            );
          }
          return <Fragment key={index}>{tok.value}</Fragment>;
        });
      return (
        <Text
          selectable={!onLongPress || block.type === 'table'}
          onLongPress={block.type === 'table' ? undefined : onLongPress}
          style={[
            {
              color: baseColor,
              fontSize,
              lineHeight,
              textAlign,
              fontWeight: strong ? '600' : '400',
            },
            block.type === 'heading' && styles.heading,
            block.type === 'heading' &&
              useSerifHeading &&
              block.level <= 2 && { fontFamily: editorialSerifFamily, fontWeight: '700' },
          ]}
        >
          {renderTokens(tokenizeInline(text, props.links))}
        </Text>
      );
    };

    // Keep image views outside native Text. Other Markdown consumers keep their own link policy.
    const withImages = (text: string, render: (part: string) => ReactNode) =>
      renderImages && text.includes('![') ? renderImages(text, render) : render(text);
    const renderInline = (
      text: string,
      color: string,
      size: number,
      height: number,
      strong = false,
      align?: 'left' | 'center' | 'right',
    ) => withImages(text, (part) => renderText(part, color, size, height, strong, align));

    if (block.type === 'heading') {
      const size = [22, 19, 17, 16, 15, 14][block.level - 1]!;
      return <View>{renderInline(block.text, theme.colors.inkStrong, size, size + 7, true)}</View>;
    }
    if (block.type === 'code') {
      return <CodeBlock language={block.language} code={block.code} />;
    }
    if (block.type === 'blockquote') {
      return (
        <View style={[styles.blockquote, { borderLeftColor: theme.colors.calloutBar }]}>
          {block.blocks.map((child, index) => (
            <Block key={index} block={child} {...props} />
          ))}
        </View>
      );
    }
    if (block.type === 'list') {
      return (
        <View style={styles.listWrap}>
          {block.items.map((item, li) => (
            <View key={li} style={styles.listRow}>
              <Text style={[styles.listBullet, { color: theme.colors.inkMuted }]}>
                {item.marker}
              </Text>
              <View style={styles.listItemBody}>
                {item.blocks.map((child, index) => (
                  <Block key={index} block={child} {...props} />
                ))}
              </View>
            </View>
          ))}
        </View>
      );
    }
    if (block.type === 'table') return <TableBlock block={block} renderInline={renderInline} />;
    if (block.type === 'hr')
      return <View style={[styles.hr, { backgroundColor: theme.colors.border }]} />;
    return <View>{renderInline(block.text, theme.colors.ink, 15, 23)}</View>;
  },
  (prev, next) =>
    prev.links === next.links &&
    prev.renderImages === next.renderImages &&
    prev.onFile === next.onFile &&
    prev.onLongPress === next.onLongPress &&
    sameBlock(prev.block, next.block),
);

const styles = StyleSheet.create({
  container: {
    gap: 10,
  },
  compactContainer: {
    gap: 6,
  },
  heading: {
    letterSpacing: -0.3,
    marginTop: 4,
  },
  blockquote: {
    borderLeftWidth: 2.5,
    paddingLeft: 12,
    paddingVertical: 2,
    gap: 4,
  },
  listWrap: {
    gap: 5,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  listBullet: {
    fontSize: 15,
    lineHeight: 23,
    minWidth: 16,
  },
  listItemBody: {
    flex: 1,
    gap: 5,
  },
  viewport: { maxWidth: '100%', flexShrink: 1 },
  more: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: 0,
    justifyContent: 'center',
    alignItems: 'center',
    width: 15,
  },
  codeBox: {
    marginLeft: 10,
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  codeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    minHeight: 44,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeLang: {
    fontSize: 12,
    flexShrink: 1,
  },
  copyCodeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
  },
  copiedLabel: {
    fontSize: 11,
    fontWeight: '600',
  },
  codeText: {
    fontSize: 13,
    lineHeight: 19,
    padding: 12,
  },
  table: {
    marginLeft: 10,
    marginVertical: 2,
    borderWidth: 1,
    borderRadius: 12,
    overflow: 'hidden',
  },
  tableRow: { flexDirection: 'row' },
  cell: { paddingHorizontal: 11, paddingVertical: 10, justifyContent: 'center' },
  hr: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 6,
  },
});
