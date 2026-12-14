import { ChannelError, type Event } from '@hi-harness/contracts';
import type { ChannelWorkerContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { FeishuIdentity } from './cli.js';
import { parseWatchLink, watchRoot, type WatchRoot } from './watch.js';

type Cli = (args: string[]) => Promise<unknown>;
const id = z.string().regex(/^[a-zA-Z0-9_-]+$/);
const version = z.object({
  document: z.object({ title: z.string(), revision_id: z.number().int() }),
});
const file = z.object({ type: z.string(), token: id });
const wikiNode = z.object({
  obj_type: z.string(),
  obj_token: id,
  node_token: id,
  space_id: id,
  has_child: z.boolean(),
});
const element = z.object({
  type: z.string(),
  text_run: z.object({ text: z.string() }).nullish(),
  person: z.object({ user_id: z.string() }).nullish(),
  docs_link: z.object({ url: z.string() }).nullish(),
});
const reply = z.object({
  reply_id: id,
  user_id: z.string(),
  create_time: z.number().int().nonnegative(),
  content: z.object({ elements: z.array(element) }),
});
const comment = z.object({
  comment_id: id,
  quote: z.string().nullish(),
  has_more: z.boolean().optional(),
  reply_list: z.object({ replies: z.array(reply) }).nullish(),
});
const stateSchema = z.object({
  owner: z.string(),
  documents: z.record(
    id,
    z.object({
      roots: z.array(z.string()),
      revision: z.number(),
      title: z.string().optional(),
      text: z.string().nullable(),
      replies: z.array(z.string()),
    }),
  ),
  restricted: z.array(z.string()),
  inaccessibleDocuments: z.array(z.string()),
});
type State = z.infer<typeof stateSchema>;
const commentsParams = { file_type: 'docx', user_id_type: 'open_id' };

async function get(cli: Cli, path: string, params: Record<string, string | number> = {}) {
  const result = await cli([
    'api',
    'GET',
    '/open-apis/' + path,
    '--params',
    JSON.stringify(params),
  ]);
  return z.object({ ok: z.literal(true), data: z.record(z.string(), z.unknown()) }).parse(result)
    .data;
}

async function* pages<T>(
  cli: Cli,
  path: string,
  params: Record<string, string | number>,
  key: string,
  schema: z.ZodType<T>,
) {
  const visited = new Set<string>();
  let token: string | undefined;
  do {
    const page = await get(cli, path, {
      ...params,
      page_size: 50,
      ...(token ? { page_token: token } : {}),
    });
    const items = schema.array().parse(page[key]);
    yield* items;
    if (!z.boolean().parse(page.has_more)) return;
    token = z
      .string()
      .min(1)
      .parse(page.page_token ?? page.next_page_token);
    if (visited.has(token)) throw new ChannelError('unavailable');
    visited.add(token);
  } while (token);
}

const inaccessible = (error: unknown) =>
  error instanceof ChannelError &&
  (error.code === 'not_found' || error.code === 'insufficient_scope');

async function wikiTarget(cli: Cli, token: string) {
  const data = await get(cli, 'wiki/v2/spaces/get_node', { token });
  return wikiNode.parse(data.node);
}
async function rawContent(cli: Cli, token: string) {
  return z
    .string()
    .parse((await get(cli, 'docx/v1/documents/' + id.parse(token) + '/raw_content')).content);
}
export async function readDocument(cli: Cli, node: string, offset: number, keyword?: string) {
  const link = id.safeParse(node).success ? { kind: 'docx', token: node } : parseWatchLink(node);
  if (link.kind === 'folder') throw new ChannelError('invalid_input');
  let token = link.token;
  if (link.kind === 'wiki') {
    const target = await wikiTarget(cli, token);
    if (target.obj_type !== 'docx') throw new ChannelError('unsupported');
    token = target.obj_token;
  }
  const content = await rawContent(cli, token);
  const text = keyword
    ? content
        .split('\n')
        .filter((line) => line.includes(keyword))
        .join('\n')
    : content;
  const end = offset + 16000;
  return {
    token,
    text: text.slice(offset, end),
    ...(text.length > end ? { nextOffset: end } : {}),
  };
}

async function discover(
  root: WatchRoot,
  cli: Cli,
  found: (token: string) => void,
  restricted: Set<string>,
) {
  if (root.kind === 'docx') {
    found(root.token);
    return;
  }
  const visited = new Set<string>();
  async function folder(token: string) {
    if (visited.has(token)) return;
    visited.add(token);
    try {
      for await (const child of pages(
        cli,
        'drive/v1/files',
        { folder_token: token },
        'files',
        file,
      )) {
        if (child.type === 'docx') found(child.token);
        if (child.type === 'folder' && root.descendants) await folder(child.token);
      }
    } catch (error) {
      if (!inaccessible(error)) throw error;
      restricted.add(root.id);
    }
  }
  async function wiki(node: z.infer<typeof wikiNode>) {
    if (visited.has(node.node_token)) return;
    visited.add(node.node_token);
    if (node.obj_type === 'docx') found(node.obj_token);
    if (!root.descendants || !node.has_child) return;
    try {
      for await (const child of pages(
        cli,
        'wiki/v2/spaces/' + node.space_id + '/nodes',
        { parent_node_token: node.node_token },
        'items',
        wikiNode,
      ))
        await wiki(child);
    } catch (error) {
      if (!inaccessible(error)) throw error;
      restricted.add(root.id);
    }
  }
  if (root.kind === 'folder') return folder(root.token);
  await wiki(await wikiTarget(cli, root.token));
}

function commentPath(token: string) {
  return 'drive/v1/files/' + id.parse(token) + '/comments';
}
async function thread(cli: Cli, token: string, row: z.infer<typeof comment>) {
  // First reply holds the parent comment text. Embedded reply lists may be truncated.
  if (row.reply_list && row.has_more === false) return row.reply_list.replies;
  const replies: z.infer<typeof reply>[] = [];
  for await (const item of pages(
    cli,
    commentPath(token) + '/' + row.comment_id + '/replies',
    commentsParams,
    'items',
    reply,
  ))
    replies.push(item);
  return replies;
}

function textOf(item: z.infer<typeof reply>, identity: FeishuIdentity) {
  return item.content.elements
    .map((el) => {
      if (el.text_run) return el.text_run.text;
      if (el.person) return el.person.user_id === identity.openId ? '@我' : '@' + el.person.user_id;
      return el.docs_link?.url || '〔' + el.type + '〕';
    })
    .join('');
}

function author(item: z.infer<typeof reply>, identity: FeishuIdentity) {
  return item.user_id === identity.openId ? identity.name + '（我）' : item.user_id;
}

function preview(text: string) {
  return text.length > 1200 ? text.slice(0, 850) + '…（节选）…' + text.slice(-300) : text;
}
function makeComment(
  identity: FeishuIdentity,
  token: string,
  title: string,
  row: z.infer<typeof comment>,
  parent: z.infer<typeof reply>,
  item: z.infer<typeof reply>,
  mentioned = false,
): Event {
  const isReply = item.reply_id !== parent.reply_id;
  const type = isReply ? 'reply' : 'comment';
  const timestamp = new Date(item.create_time * 1000).toISOString();
  const mentionedMe =
    mentioned || item.content.elements.some((el) => el.person?.user_id === identity.openId);
  const body = `飞书文档《${title}》 · ${timestamp}\n${author(item, identity)} ${isReply ? '回复' : '评论'}${mentionedMe ? '，提到了我' : ''}：${textOf(item, identity)}`;
  const context = [
    isReply ? author(parent, identity) + ' 的原评论：' + textOf(parent, identity) : '',
    row.quote ? '划词原文：' + row.quote : '',
  ]
    .filter(Boolean)
    .join('\n');
  return {
    request_id: [
      identity.appId,
      identity.tenantKey,
      identity.openId,
      token,
      type,
      isReply ? item.reply_id : row.comment_id,
    ].join(':'),
    timestamp,
    client: {
      os: 'cloud',
      app: 'feishu.docs',
      detail: {
        event_type: type,
        file_token: token,
        comment_id: row.comment_id,
        reply_id: item.reply_id,
      },
    },
    body,
    ...(context ? { context } : {}),
    ...(body.length > 1200 || context.length > 1200
      ? {
          decision_preview: {
            body: preview(body),
            ...(context ? { context: preview(context) } : {}),
          },
        }
      : {}),
  };
}

export async function normalizeNotice(
  input: {
    identity: FeishuIdentity;
    fileToken: string;
    commentId: string;
    replyId: string | null;
    isReply: boolean;
    isMentioned: boolean;
  },
  cli: Cli,
): Promise<Event | null> {
  const { identity, fileToken, commentId, replyId, isReply, isMentioned } = input;
  const { document } = version.parse(await get(cli, 'docx/v1/documents/' + id.parse(fileToken)));
  const result = await cli([
    'drive',
    '+batch-query-comments',
    '--token',
    fileToken,
    '--type',
    'docx',
    '--comment-ids',
    id.parse(commentId),
  ]);
  const { data } = z
    .object({ ok: z.literal(true), data: z.object({ items: z.array(comment) }) })
    .parse(result);
  const row = data.items.find((c) => c.comment_id === commentId);
  if (!row) return null;
  const replies = await thread(cli, fileToken, row);
  const parent = replies[0],
    item = !isReply && replyId === null ? parent : replies.find((r) => r.reply_id === replyId);
  if (!parent || !item || (item.reply_id !== parent.reply_id) !== isReply) return null;
  return makeComment(identity, fileToken, document.title, row, parent, item, isMentioned);
}

function excerpt(before: string, after: string) {
  const previous = before.split('\n'),
    current = after.split('\n');
  let start = 0,
    tail = 0;
  while (start < previous.length && start < current.length && previous[start] === current[start])
    start++;
  while (
    tail < previous.length - start &&
    tail < current.length - start &&
    previous[previous.length - 1 - tail] === current[current.length - 1 - tail]
  )
    tail++;
  const removed = previous.slice(start, previous.length - tail).join('\n');
  const added = current.slice(start, current.length - tail).join('\n');
  const clip = (text: string) => (text.length > 600 ? text.slice(0, 600) + '…（节选）' : text);
  return [removed ? '上次文本：' + clip(removed) : '', added ? '当前文本：' + clip(added) : '']
    .filter(Boolean)
    .join('\n');
}

async function scan(
  token: string,
  roots: string[],
  identity: FeishuIdentity,
  previous: State['documents'][string] | undefined,
  cli: Cli,
  run: ChannelWorkerContext,
) {
  const path = 'docx/v1/documents/' + token;
  const { document } = version.parse(await get(cli, path));
  const revision = document.revision_id;
  let text = previous?.text ?? null;
  if (previous?.revision !== revision) {
    text = null;
    try {
      const content = await rawContent(cli, token);
      // The raw-content endpoint has no revision argument. Don't credit a concurrent edit to an older version.
      const confirmed = version.parse(await get(cli, path)).document.revision_id;
      if (confirmed === revision && content.length <= 32768) text = content;
    } catch (error) {
      if (!inaccessible(error)) throw error;
    }
    if (previous) {
      const timestamp = new Date().toISOString();
      const diff = previous.text !== null && text !== null ? excerpt(previous.text, text) : '';
      const event: Event = {
        request_id: [
          identity.appId,
          identity.tenantKey,
          identity.openId,
          token,
          'revision',
          revision,
        ].join(':'),
        timestamp,
        client: {
          os: 'cloud',
          app: 'feishu.docs',
          detail: { event_type: 'revision', file_token: token, revision },
        },
        body:
          '飞书文档《' +
          document.title +
          '》版本从 ' +
          previous.revision +
          ' 更新到 ' +
          revision +
          '，发现更新于 ' +
          timestamp +
          (diff ? '\n' + diff : ''),
      };
      await run.commit({ event });
    }
  }
  const seen = new Set(previous?.replies),
    current = new Set<string>();
  for await (const row of pages(cli, commentPath(token), commentsParams, 'items', comment)) {
    const replies = await thread(cli, token, row);
    const parent = replies[0];
    if (!parent) continue;
    for (const item of replies) {
      if (current.has(item.reply_id)) continue;
      current.add(item.reply_id);
      if (previous && !seen.has(item.reply_id))
        await run.commit({
          event: makeComment(identity, token, document.title, row, parent, item),
        });
    }
  }
  return { roots, revision, title: document.title, text, replies: [...current] };
}

export async function collectDocs(
  input: { identity: FeishuIdentity; connectedAt: number },
  run: ChannelWorkerContext,
) {
  const { identity } = input;
  const owner = JSON.stringify([identity.appId, identity.tenantKey, identity.openId]);
  const saved = stateSchema.nullable().parse(await run.request('checkpoint'));
  const state: State =
    saved?.owner === owner
      ? saved
      : { owner, documents: {}, restricted: [], inaccessibleDocuments: [] };
  const roots = watchRoot.array().parse(await run.request('watch'));
  const targets = new Map<string, string[]>(),
    restricted = new Set<string>(),
    denied = new Set<string>();
  const cli: Cli = (args) => {
    run.signal.throwIfAborted();
    run.progress('docs.read');
    return run.request('cli', args);
  };
  for (const root of roots) {
    try {
      await discover(
        root,
        cli,
        (token) => targets.set(token, [...(targets.get(token) ?? []), root.id]),
        restricted,
      );
    } catch (error) {
      if (!inaccessible(error)) throw error;
      restricted.add(root.id);
    }
  }
  for (const [token, owners] of targets) {
    const old = state.documents[token];
    const previous = old?.roots.some((root) => owners.includes(root)) ? old : undefined;
    try {
      state.documents[token] = await scan(token, owners, identity, previous, cli, run);
      // A later document can fail. Persist each completed baseline so subsequent edits remain visible.
      if (
        !previous ||
        previous.revision !== state.documents[token].revision ||
        JSON.stringify(previous.replies) !== JSON.stringify(state.documents[token].replies)
      )
        await run.commit({ checkpoint: state });
    } catch (error) {
      if (!inaccessible(error)) throw error;
      denied.add(token);
      for (const owner of owners) restricted.add(owner);
    }
  }
  for (const [token, doc] of Object.entries(state.documents))
    if (!targets.has(token) && !doc.roots.some((root) => restricted.has(root)))
      delete state.documents[token];
  state.restricted = [...restricted];
  state.inaccessibleDocuments = [...denied];
  await run.commit({ checkpoint: state });
}
