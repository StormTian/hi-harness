import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  ApplicationError,
  dataScopeKey,
  type RequestContext,
  type SessionReferenceProvider,
  type SessionReferenceService,
} from '@hi-harness/contracts';
import { readTextFile, writePrivateTextFile } from '@hi-harness/fs';
import { createPromptService } from '@hi-harness/prompts';

/** Snapshot selected material once; neither listings nor references resume native sessions. */
export function createSessionReferenceService(options: {
  root: string;
  providers(context: RequestContext): Promise<SessionReferenceProvider[]>;
}): SessionReferenceService {
  const prompts = createPromptService();
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const snapshotPath = (context: RequestContext, id: string) =>
    join(
      options.root,
      digest(JSON.stringify([dataScopeKey(context.scope), context.principalId])),
      id + '.txt',
    );
  async function provider(context: RequestContext, id: string) {
    const found = (await options.providers(context)).find((item) => item.id === id);
    if (!found) throw new ApplicationError('not_found', '会话来源不可用');
    return found;
  }
  return {
    async preview(context, id) {
      if (!/^[a-f0-9]{64}$/.test(id))
        throw new ApplicationError('invalid_request', 'Invalid reference ID');
      try {
        return { content: await readTextFile(snapshotPath(context, id)) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw new ApplicationError('not_found', '引用快照不存在');
        throw error;
      }
    },
    async sources(context) {
      return (await options.providers(context)).map(
        ({ id, label, urlOrigins, iconUrl, projects, searchable, profileId }) => ({
          id,
          label,
          ...(urlOrigins ? { urlOrigins } : {}),
          ...(iconUrl ? { iconUrl } : {}),
          ...(searchable ? { searchable } : {}),
          ...(profileId ? { profileId } : {}),
          ...(projects ? { hasProjects: true } : {}),
        }),
      );
    },
    async list(context, input, listOptions) {
      return (await provider(context, input.sourceId)).list(
        input.query ?? '',
        input.cursor,
        listOptions,
      );
    },
    async projects(context, { sourceId, ...query }) {
      const source = await provider(context, sourceId);
      if (!source.projects) throw new ApplicationError('not_found', '此会话来源没有项目');
      return source.projects(query);
    },
    async prepare(context, input) {
      const source = await provider(context, input.sourceId);
      const item = await source.read(input);
      if (!item.content.trim()) throw new ApplicationError('not_found', '会话没有可引用的正文');
      if (Buffer.byteLength(item.content, 'utf8') > 16_777_216)
        throw new ApplicationError('invalid_request', '会话超过 16 MiB，请选择较小的会话');
      const id = digest(JSON.stringify([source.id, item.id, item.content]));
      const path = snapshotPath(context, id);
      await writePrivateTextFile(path, item.content);
      const excerpt = Array.from(item.content).slice(0, 3000).join('');
      const prompt = await prompts.render({
        id: 'conversation.reference',
        version: '1.1.0',
        variables: {
          reference: JSON.stringify({
            source: source.label,
            title: item.title,
            path,
            excerpt,
            truncated: excerpt.length < item.content.length,
          }),
        },
      });
      return {
        id,
        title: item.title,
        sourceId: source.id,
        sourceLabel: source.label,
        ...(input.url ? { sourceUrl: input.url } : {}),
        ...(source.iconUrl ? { iconUrl: source.iconUrl } : {}),
        contextText: prompt.text.trim(),
      };
    },
  };
}
