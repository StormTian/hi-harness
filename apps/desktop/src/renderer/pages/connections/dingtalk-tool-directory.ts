import type { ChannelCapability, Page } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { isMessageKey } from '../../i18n/locale-messages.js';

export function dingTalkToolPage(
  tools: readonly ChannelCapability[],
  query: string,
  start: number,
  limit: number,
): Page<ChannelCapability> {
  const search = query.toLowerCase();
  const matches = tools
    .map((tool) => {
      const name = `cap.tools.${tool.id}.name`;
      const description = `cap.tools.${tool.id}.description`;
      return isMessageKey(name) && isMessageKey(description)
        ? { ...tool, name: t(name), description: t(description) }
        : tool;
    })
    .filter((tool) =>
      [tool.id, tool.name, tool.description].join(' ').toLowerCase().includes(search),
    );
  const end = start + limit;
  return {
    items: matches.slice(start, end),
    ...(end < matches.length && { nextCursor: String(end) }),
  };
}
