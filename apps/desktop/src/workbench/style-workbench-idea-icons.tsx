import type { CSSProperties } from 'react';
import type { HhTheme } from '@hi-harness/design-tokens';
import { TopicIcon, topicIconPalettes, type TopicIconKind } from '../renderer/ui/topic-icon.js';
import { desktopLanguage } from '../renderer/i18n/locale.js';
import './style-workbench-idea-icons.css';

const topicLabels = {
  'connect-apps': ['连接应用', 'Work apps'],
  'sync-memory': ['同步记忆', 'Agent memory'],
  'intro-work': ['聊聊工作', 'Work style'],
  projects: ['跟进项目', 'Projects'],
  meetings: ['例会', 'Meetings'],
  messages: ['消息', 'Messages'],
  'industry-watch': ['行业动态', 'Industry watch'],
  deadlines: ['截止日', 'Deadlines'],
  'daily-plan': ['开工清单', 'Daily plan'],
  'weekly-report': ['周报', 'Weekly report'],
  'clean-backlog': ['整理资料', 'Backlog'],
  documents: ['文档', 'Documents'],
  todos: ['待办', 'To-dos'],
  inspection: ['巡检', 'Inspection'],
  discover: ['探索', 'Discovery'],
  progress: ['进展', 'Progress'],
  goal: ['目标', 'Goals'],
} as const satisfies Record<TopicIconKind, readonly [zh: string, en: string]>;

const colorRoles = [
  ['light', '浅色底板', 'Light surface'],
  ['dark', '深色底板', 'Dark surface'],
] as const;

const recipe = [
  {
    zh: [
      '圆角底板',
      '标准尺寸 40 × 40px，圆角 12px。紧凑尺寸等比缩至 24px。两个底板色做 145° 线性渐变。',
    ],
    en: [
      'Rounded tile',
      'Use a 40 × 40 px tile with a 12 px radius. Scale it to 24 px for compact uses. Blend the two surface colors at 145°.',
    ],
  },
  {
    zh: [
      '图形线条',
      '复用共享 SVG 轮廓。浅色主题用黑色，深色主题用浅色线条。图形按底板尺寸的 51% 居中，按实际视口换算线宽。卡片用 1.5px，紧凑尺寸用 1.2px，灵感菜单用 0.6px。',
    ],
    en: [
      'Glyph strokes',
      'Use the shared SVG outline with black strokes in light mode and light strokes in dark mode. Center it at 51% of the tile size. Use 1.5 CSS px for cards, 1.2 CSS px for compact icons, and 0.6 CSS px in the inspiration menu.',
    ],
  },
] as const;

export function TopicIconGuidelines({ theme }: { theme: HhTheme }) {
  const english = desktopLanguage() === 'en';
  const style = {
    '--wb-idea-light-surface': theme.colors.app,
    '--wb-idea-light-ink': theme.colors.ink,
    '--wb-idea-dark-surface': theme.colors['app-dark'],
    '--wb-idea-dark-ink': theme.colors['ink-dark'],
  } as CSSProperties;

  return (
    <div className="wb-topic-icons" style={style}>
      <p>
        {english
          ? 'Use 40 px for standard icons and 24 px for compact icons. Keep the same palette wherever a topic appears.'
          : '标准图标用 40px，紧凑图标用 24px。同一主题在不同入口沿用同一组配色。'}
      </p>
      <ul className="wb-topic-icons-samples" role="list">
        {(Object.keys(topicIconPalettes) as TopicIconKind[]).map((kind) => {
          const palette = topicIconPalettes[kind];
          return (
            <li key={kind}>
              <h4>{topicLabels[kind][english ? 1 : 0]}</h4>
              <div className="wb-topic-icons-previews">
                {(['light', 'dark'] as const).map((mode) => (
                  <div key={mode} className="wb-topic-icons-preview" data-mode={mode}>
                    <div>
                      <TopicIcon kind={kind} mode={mode} />
                      {kind !== 'progress' && (
                        <TopicIcon
                          kind={kind}
                          size={kind === 'goal' ? 'compact' : 'menu'}
                          mode={mode}
                        />
                      )}
                    </div>
                    <span>
                      {mode === 'light' ? (english ? 'Light' : '浅色') : english ? 'Dark' : '深色'}
                    </span>
                  </div>
                ))}
              </div>
              <dl className="wb-topic-icons-colors">
                {colorRoles.map(([mode, zh, en]) => (
                  <div key={mode}>
                    <dt>{english ? en : zh}</dt>
                    <dd>
                      {palette[mode].map((color) => (
                        <span key={color}>
                          <i aria-hidden="true" style={{ backgroundColor: color }} />
                          <code>{color}</code>
                        </span>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </li>
          );
        })}
      </ul>
      <h4>{english ? 'Drawing guidelines' : '绘制规范'}</h4>
      <ol className="wb-topic-icons-recipe">
        {recipe.map((step) => {
          const [title, description] = english ? step.en : step.zh;
          return (
            <li key={title}>
              <strong>{title}</strong>
              <p>{description}</p>
            </li>
          );
        })}
      </ol>
      <p>
        <strong>{english ? 'For new topics' : '扩展主题'}</strong>
        {english ? ' Add the glyph and palette in ' : '时，在 '}
        <code>topic-icon.tsx</code>
        {english
          ? '. Choose two tones of the same hue for each mode and check the outline at its smallest size on both backgrounds.'
          : ' 添加图形和配色。每种模式选同色系的两个底板色，并在两种背景下用最小尺寸确认轮廓清晰。'}
      </p>
    </div>
  );
}
