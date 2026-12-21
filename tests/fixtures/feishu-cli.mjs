#!/usr/bin/env node
// Synthetic upstream for the Gateway scenario. Keep the real executable boundary and CLI envelopes.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
assert.equal(process.env.HOME, undefined);
assert.equal(process.env.LARKSUITE_CLI_CONFIG_DIR, '.');
assert.ok(process.env.LARKSUITE_CLI_DATA_DIR);
const scenario = JSON.parse(readFileSync(new URL('./scenario.json', import.meta.url)));
let args = process.argv.slice(2);
if (args[0] === '--profile') args = args.slice(2);
const [service, action, path] = args;
const flag = (name) => args[args.indexOf(name) + 1];
const output = (value) => console.log(JSON.stringify(value));
const ok = (data) => output({ ok: true, data });
const fail = (type, subtype) => {
  console.error(JSON.stringify({ ok: false, error: { type, subtype } }, null, 2));
  process.exit(1);
};
if (scenario.record)
  appendFileSync(new URL('./commands.jsonl', import.meta.url), JSON.stringify(args) + '\n');
const user = existsSync('user') ? readFileSync('user', 'utf8') : 'ou_self';
const app = { appId: 'cli_synthetic', brand: 'feishu' };
if (service === 'whoami') {
  if (!existsSync('registered')) fail('authentication', 'not_configured');
  output(app);
} else if (service === 'config' && action === 'init') {
  console.error('https://open.feishu.cn/page/cli?synthetic=1');
  if (scenario.waitForAuthorization) await new Promise((done) => setTimeout(done, 30_000));
  writeFileSync('registered', 'yes');
} else if (service === 'config' && action === 'remove') {
  for (const file of ['registered', 'scope']) rmSync(file, { force: true });
} else if (service === 'auth' && action === 'login') {
  console.error('https://accounts.feishu.cn/oauth/v1/device/verify?synthetic=1');
  if (scenario.waitForAuthorization) await new Promise((done) => setTimeout(done, 30_000));
  if (scenario.deny) fail('authorization', 'permission_denied');
  if (scenario.user) writeFileSync('user', scenario.user);
  writeFileSync('scope', flag('--scope'));
} else if (service === 'auth' && action === 'status') {
  output({
    ...app,
    identities: { user: { openId: user, scope: readFileSync('scope', 'utf8') } },
  });
} else if (path === '/open-apis/authen/v1/user_info') {
  if (!existsSync('scope')) fail('authentication', 'user_unauthorized');
  ok({ tenant_key: 'tenant1', open_id: user, name: '小李' });
} else if (service === 'event' && args.includes('--dry-run')) {
  ok({
    decision: {
      status: 'blocked',
      preconditions: [
        {
          name: 'console_event_published',
          status: 'blocked',
          hint: 'Open https://open.feishu.cn/page/launcher?clientID=cli_synthetic&addons=synthetic',
        },
      ],
    },
  });
} else if (service === 'drive' && action === '+search') {
  assert.ok(args.includes('--query=发布方案'));
  ok({
    results: [{ title: '发布方案', result_meta: { url: 'https://example.feishu.cn/docx/Doc123' } }],
    has_more: false,
  });
} else if (service === 'mail' && action === 'user_mailboxes' && path === 'profile') {
  assert.equal(flag('--user-mailbox-id'), 'me');
  ok(
    scenario.noMailbox
      ? { primary_email_address: '', not_found_reason: 'mailbox address not found' }
      : { primary_email_address: 'owner@example.com' },
  );
} else if (service === 'mail' && action === '+triage') {
  if (scenario.failMail) fail('api', 'unavailable');
  const messages = [
    { message_id: 'm1', subject: '上线确认', date: '2026-01-01T01:00:00Z' },
    { message_id: 'm2', subject: '报销通知', date: '2026-01-01T02:00:00Z' },
  ];
  if (scenario.mailAt)
    messages.push({
      message_id: 'm3',
      subject: user === 'ou_self' ? '验收完成' : '财务复核',
      date: new Date(scenario.mailAt).toISOString(),
    });
  if (scenario.recoveryAt)
    messages.push({
      message_id: 'm4',
      subject: '延期确认',
      date: new Date(scenario.recoveryAt).toISOString(),
    });
  const query = args.find((a) => a.startsWith('--query='))?.slice(8);
  if (args.includes('--filter')) assert.equal(JSON.parse(flag('--filter')).folder, 'INBOX');
  output({
    messages: messages.filter((m) => !query || m.subject.includes(query)),
    has_more: false,
  });
} else if (service === 'mail' && action === '+message') {
  assert.ok(args.includes('--message-id=m1'));
  ok({
    message_id: 'm1',
    head_from: { mail_address: 'qa@example.com', name: '王芳' },
    subject: '上线确认',
    body_plain_text: '请确认周五 18:00 的发布窗口。',
  });
} else if (action === '+send' || action === '+messages-send') {
  assert.equal(flag('--as'), 'user');
  if (scenario.dropReceipt) process.exit(1);
  ok({ message_id: service === 'im' ? 'om_release' : 'sent1' });
} else if (service === 'im' && action === '+chat-list') {
  if (scenario.chatListFailure) {
    if (args.includes('--page-token')) fail('api', 'unavailable');
    ok({
      chats: [{ chat_id: 'oc_small', chat_mode: 'group', name: '小群' }],
      has_more: true,
      page_token: scenario.chatListFailure === 'missing token' ? undefined : 'list-page-2',
    });
  } else if (scenario.chatListLoop) {
    const loop = scenario.chatListLoop.map(String);
    const current = args.includes('--page-token') ? flag('--page-token') : undefined;
    let nextToken;
    if (!current) nextToken = loop[0];
    else {
      const position = loop.indexOf(current);
      if (position < 0) throw Error('unexpected chat list loop token');
      nextToken = loop[(position + 1) % loop.length];
    }
    const chats = [{ chat_id: 'oc_group', chat_mode: 'group', name: '测试项目组' }];
    if (scenario.smallChat) chats.push({ chat_id: 'oc_small', chat_mode: 'group', name: '小群' });
    ok({ chats, has_more: true, page_token: nextToken });
  } else if (scenario.chatListRepeatAt) {
    const current = args.includes('--page-token') ? String(flag('--page-token')) : undefined;
    const index = current ? Number(current.replace('list-page-', '')) : 1;
    if (!Number.isInteger(index) || index < 1) throw Error('unexpected chat list page token');
    const nextToken =
      index === scenario.chatListRepeatAt ? (current ?? 'list-page-1') : 'list-page-' + (index + 1);
    const chats = [{ chat_id: 'oc_group', chat_mode: 'group', name: '测试项目组' }];
    ok({ chats, has_more: true, page_token: nextToken });
  } else if (scenario.rootPages) {
    const chats = [{ chat_id: 'oc_group', chat_mode: 'group', name: '测试项目组' }];
    for (let i = 2; i <= 1 + (scenario.extraGroups ?? 0); i++)
      chats.push({ chat_id: 'oc_group_' + i, chat_mode: 'group', name: '项目组' + i });
    if (scenario.smallChat) chats.push({ chat_id: 'oc_small', chat_mode: 'group', name: '小群' });
    ok({ chats, has_more: false });
  } else
    ok({
      chats: [
        { chat_id: 'oc_handoff', chat_mode: 'group', name: '交接群' },
        { chat_id: 'oc_noise', chat_mode: 'group', name: '静默群' },
        { chat_id: 'oc_alert', chat_mode: 'group', name: '发布群' },
        { chat_id: 'oc_group', chat_mode: 'group', name: '测试项目组' },
      ],
      has_more: false,
    });
} else if (path === '/open-apis/im/v1/messages') {
  const params = JSON.parse(flag('--params'));
  if (params.with_sender_name !== true) throw Error('sender names absent');
  if (params.start_time && scenario.unavailableChats?.includes(params.container_id))
    fail('api', 'unavailable');
  const old = {
    message_id: 'om_parent',
    msg_type: 'text',
    create_time: '1000',
    thread_id: 'omt_topic',
    sender: { id: 'ou_peer', sender_name: '王芳' },
    body: { content: '{"text":"原定周四交付"}' },
  };
  const isBigGroup =
    params.container_id_type === 'chat' &&
    (params.container_id === 'oc_group' || /^oc_group_\d+$/.test(params.container_id));
  if (params.start_time && scenario.invalidChats?.includes(params.container_id)) {
    ok({ items: 'invalid', has_more: false });
  } else if (params.container_id_type === 'chat' && !isBigGroup) {
    const chatMessages = {
      oc_handoff: scenario.handoffTailAt
        ? [['om_handoff_3', '最后核对签收']]
        : [
            ['om_handoff_1', '接班先看待办清单'],
            ['om_handoff_2', '再查邮件附件'],
          ],
      oc_noise: [
        ['om_muted', '静默群例行播报', 'ou_lead'],
        ['om_muted_mention', '定向提醒请核对', 'ou_peer', true],
        ['om_all', '@_all 本次发布延期'],
      ],
      oc_alert: [
        ['om_release_1', '准备发布窗口'],
        ['om_release_2', '现在开闸', 'ou_lead'],
      ],
      oc_small: [['om_small', '小群新消息', 'ou_peer', true]],
    };
    const rows = chatMessages[params.container_id];
    const sentAt =
      params.container_id === 'oc_handoff' ? (scenario.handoffTailAt ?? scenario.at) : scenario.at;
    assert.ok(rows);
    ok({
      items: scenario.at
        ? rows.map(([message_id, text, sender = 'ou_peer', mentioned], i) => ({
            message_id,
            msg_type: 'text',
            create_time: String(sentAt + i),
            sender: { id: sender, sender_name: sender === 'ou_lead' ? '王经理' : '王芳' },
            body: { content: JSON.stringify({ text }) },
            ...(mentioned ? { mentions: [{ id: { open_id: 'ou_self' }, name: '小李' }] } : {}),
          }))
        : [],
      has_more: false,
    });
  } else if (params.container_id_type === 'chat') {
    if (scenario.rootPages) {
      if (params.start_time) {
        if (scenario.incrementalLoop) {
          const loop = scenario.incrementalLoop;
          const current = params.page_token ? String(params.page_token) : undefined;
          let nextToken;
          if (!current) nextToken = loop[0];
          else {
            const position = loop.indexOf(current);
            if (position < 0) throw Error('unexpected incremental loop token');
            nextToken = loop[(position + 1) % loop.length];
          }
          ok({ items: [], has_more: true, page_token: nextToken });
        } else {
          const items = scenario.at
            ? [
                {
                  message_id:
                    params.container_id === 'oc_group'
                      ? 'om_latest'
                      : 'om_latest_' + params.container_id,
                  msg_type: 'text',
                  create_time: String(scenario.at),
                  sender: { id: 'ou_peer', sender_name: '王芳' },
                  body: { content: JSON.stringify({ text: '增量消息 @_user_1' }) },
                  mentions: [{ id: { open_id: 'ou_self' }, key: '@_user_1', name: '小李' }],
                },
              ]
            : [];
          if (scenario.newChatAt)
            items.push({
              message_id: scenario.newChatId ?? 'om_chat_new',
              msg_type: 'text',
              create_time: String(scenario.newChatAt),
              thread_id: scenario.newChatThreadId,
              sender: { id: 'ou_peer', sender_name: '王芳' },
              body: { content: JSON.stringify({ text: scenario.newChatText ?? '普通新消息' }) },
              ...(scenario.newChatMention
                ? { mentions: [{ id: { open_id: 'ou_self' }, key: '@_user_1', name: '小李' }] }
                : {}),
            });
          if (scenario.incrementalThreadIds)
            for (const [i, threadId] of scenario.incrementalThreadIds.entries())
              items.push({
                message_id: 'om_incremental_root_' + i,
                msg_type: 'text',
                create_time: String((scenario.at ?? Date.now()) + i),
                thread_id: threadId,
                sender: { id: 'ou_peer', sender_name: '王芳' },
                body: { content: JSON.stringify({ text: '增量话题根消息 ' + (i + 1) }) },
              });
          ok({ items, has_more: false });
        }
      } else {
        const total = scenario.rootPages;
        const index = params.page_token
          ? Number(String(params.page_token).replace('root-page-', ''))
          : 1;
        if (!Number.isInteger(index) || index < 1 || index > total)
          throw Error('unexpected root page token');
        if (scenario.rootUnauthorized) fail('authentication', 'user_unauthorized');
        if (scenario.rootUnavailable) fail('api', 'unavailable');
        if (scenario.failRootAt === index) fail('api', 'unavailable');
        if (index === total) {
          const rootOld =
            params.container_id === 'oc_group'
              ? old
              : {
                  message_id: 'om_parent_' + params.container_id,
                  msg_type: 'text',
                  create_time: '1000',
                  sender: { id: 'ou_peer', sender_name: '王芳' },
                  body: old.body,
                };
          const second =
            scenario.secondThread && params.container_id === 'oc_group'
              ? {
                  message_id: 'om_second_parent',
                  msg_type: 'text',
                  create_time: '1000',
                  thread_id: 'omt_second',
                  sender: { id: 'ou_peer', sender_name: '王芳' },
                  body: { content: JSON.stringify({ text: '第二个旧话题' }) },
                }
              : undefined;
          const locked = scenario.lockedThread
            ? {
                message_id: 'om_locked_parent',
                msg_type: 'text',
                create_time: '1000',
                thread_id: 'omt_locked',
                sender: { id: 'ou_peer', sender_name: '王芳' },
                body: { content: JSON.stringify({ text: '锁定的旧话题' }) },
              }
            : undefined;
          ok({
            items: [rootOld, ...(second ? [second] : []), ...(locked ? [locked] : [])],
            has_more: false,
          });
        } else
          ok({
            items: [
              {
                message_id: 'om_root_' + index,
                msg_type: 'text',
                create_time: String(1000 + (total - index) * 1000),
                sender: { id: 'ou_peer', sender_name: '王芳' },
                body: { content: JSON.stringify({ text: '历史根消息 ' + index }) },
              },
            ],
            has_more: true,
            page_token:
              index === scenario.rootRepeatAt
                ? (params.page_token ?? 'root-page-' + index)
                : 'root-page-' + (index + 1),
          });
      }
    } else {
      const rows = [old];
      if (scenario.at && !scenario.failPage)
        rows.push(
          {
            message_id: 'om_system',
            create_time: String(scenario.at),
            msg_type: 'system',
            body: { content: JSON.stringify({ template: '群设置已更新' }) },
          },
          {
            message_id: 'om_merged',
            create_time: String(scenario.at),
            msg_type: 'merge_forward',
            sender: { sender_type: 'app' },
            body: { content: '[Merged forward]' },
          },
        );
      ok({ items: rows, has_more: false });
    }
  } else if (scenario.rootPages) {
    if (
      scenario.threadUnavailable === params.container_id ||
      scenario.unavailableThreads?.includes(params.container_id)
    )
      fail('api', 'unavailable');
    if (scenario.threadInaccessible === params.container_id) {
      if (scenario.threadInaccessibleAfter) {
        const file = new URL('./counters.json', import.meta.url);
        const counters = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
        const key = 'inaccessible:' + params.container_id;
        counters[key] = (counters[key] ?? 0) + 1;
        writeFileSync(file, JSON.stringify(counters));
        if (counters[key] > scenario.threadInaccessibleAfter)
          fail('authorization', 'permission_denied');
      } else fail('authorization', 'permission_denied');
    }
    if (scenario.lockedThread && params.container_id === 'omt_locked')
      fail('authorization', 'permission_denied');
    if (params.container_id === 'omt_locked') {
      ok({ items: [], has_more: false });
    } else if (params.container_id === 'omt_topic' && scenario.threadLoop) {
      const loop = scenario.threadLoop.map(String);
      const current = params.page_token ? String(params.page_token) : undefined;
      let nextToken;
      if (!current) nextToken = loop[0];
      else {
        const position = loop.indexOf(current);
        if (position < 0) throw Error('unexpected thread loop token');
        nextToken = loop[(position + 1) % loop.length];
      }
      ok({ items: [], has_more: true, page_token: nextToken });
    } else if (params.container_id === 'omt_second') {
      ok({
        items: scenario.at
          ? [
              {
                message_id: 'om_second_reply',
                msg_type: 'text',
                create_time: String(scenario.at),
                thread_id: 'omt_second',
                parent_id: 'om_parent',
                sender: { id: 'ou_peer', sender_name: '王芳' },
                body: { content: JSON.stringify({ text: '第二话题回复 @_user_1' }) },
                mentions: [{ id: { open_id: 'ou_self' }, key: '@_user_1', name: '小李' }],
              },
            ]
          : [],
        has_more: false,
      });
    } else if (scenario.manyRefs) {
      const total = scenario.manyRefs;
      ok({
        items: scenario.at
          ? Array.from({ length: total }, (_, i) => ({
              message_id: 'om_many_' + (i + 1),
              msg_type: 'text',
              create_time: String(scenario.at + i + 1),
              thread_id: 'omt_topic',
              parent_id: 'om_ref_' + (i + 1),
              sender: { id: 'ou_peer', sender_name: '王芳' },
              body: { content: JSON.stringify({ text: '引用回复 ' + (i + 1) }) },
              mentions: [{ id: { open_id: 'ou_self' }, name: '小李' }],
            }))
          : [],
        has_more: false,
      });
    } else if (scenario.threadPages && scenario.threadPages > 1) {
      const total = scenario.threadPages;
      const repeated = params.page_token === 'thread-loop';
      const index = repeated
        ? (scenario.threadRepeatAt ?? 1)
        : params.page_token
          ? Number(String(params.page_token).replace('thread-page-', ''))
          : 1;
      if (!Number.isInteger(index) || index < 1 || index > total)
        throw Error('unexpected thread page token');
      if (scenario.failThreadPageAt === index) fail('api', 'unavailable');
      const reply = {
        ...old,
        message_id: 'om_retry_' + index,
        create_time: String(scenario.at + index),
        parent_id: 'om_parent',
        body: { content: JSON.stringify({ text: '重试第' + index + '页 @_user_1 同步' }) },
        mentions: [{ id: { open_id: 'ou_self' }, key: '@_user_1', name: '小李' }],
      };
      if (scenario.threadRepeatAt === index)
        ok({ items: [reply], has_more: true, page_token: 'thread-loop' });
      else if (index === total) ok({ items: [reply], has_more: false });
      else ok({ items: [reply], has_more: true, page_token: 'thread-page-' + (index + 1) });
    } else {
      ok({
        items: scenario.at
          ? [
              {
                ...old,
                message_id: 'om_new',
                create_time: String(scenario.at),
                parent_id: 'om_parent',
                body: {
                  content: JSON.stringify({
                    text: '@_user_10，改到周五 18:00，请 @_user_1 同步测试。',
                  }),
                },
                mentions: [
                  { id: { open_id: 'ou_self' }, key: '@_user_1', name: '小李' },
                  { id: 'ou_peer', key: '@_user_10', name: '王芳' },
                ],
              },
            ]
          : [],
        has_more: false,
      });
    }
  } else if (!scenario.at) ok({ items: [], has_more: false });
  else if (!params.page_token) {
    ok({
      items: [
        {
          ...old,
          message_id: 'om_new',
          create_time: String(scenario.at),
          parent_id: 'om_parent',
          body: {
            content: JSON.stringify({ text: '@_user_10，改到周五 18:00，请 @_user_1 同步测试。' }),
          },
          mentions: [
            { id: { open_id: 'ou_self' }, key: '@_user_1', name: '小李' },
            { id: 'ou_peer', key: '@_user_10', name: '王芳' },
          ],
        },
      ],
      has_more: true,
      page_token: 'reply-page',
    });
  } else {
    if (params.page_token !== 'reply-page') throw Error('unexpected page token');
    if (scenario.failPage) fail('api', 'unavailable');
    ok({
      items: [
        {
          ...old,
          message_id: 'om_second_page',
          msg_type: 'post',
          body: {
            content: JSON.stringify({
              zh_cn: {
                title: '跨页回复',
                content: [
                  [
                    { tag: 'text', text: '我会补充验收清单。' },
                    { tag: 'img', image_key: 'img_receipt' },
                  ],
                ],
              },
            }),
          },
          create_time: String(scenario.at),
          parent_id: 'om_parent',
        },
      ],
      has_more: false,
    });
  }
} else if (/^\/open-apis\/im\/v1\/messages\/om_ref_\d+$/.test(path)) {
  const ref = String(path.split('/').pop());
  ok({
    items: [
      {
        message_id: ref,
        msg_type: 'text',
        create_time: '1000',
        sender: { id: 'ou_peer', sender_name: '王芳' },
        body: { content: JSON.stringify({ text: '原消息 ' + ref.replace('om_ref_', '') }) },
      },
    ],
  });
} else if (path === '/open-apis/im/v1/messages/om_parent') {
  ok({
    items: [
      {
        message_id: 'om_parent',
        msg_type: 'interactive',
        create_time: '1000',
        sender: { id: 'ou_peer', sender_name: '王芳' },
        body: {
          content: JSON.stringify({
            header: { title: { tag: 'plain_text', content: '原议题' } },
            elements: [{ tag: 'div', text: { tag: 'lark_md', content: '原定周四交付' } }],
            action: { value: 'PRIVATE_CALLBACK_DATA' },
          }),
        },
      },
    ],
  });
} else if (path === '/open-apis/drive/v1/files') ok({ files: [], has_more: false });
else if (path === '/open-apis/docx/v1/documents/Doc123')
  ok({ document: { title: '发布方案', revision_id: scenario.at ? 2 : 1 } });
else if (path === '/open-apis/docx/v1/documents/Doc123/raw_content')
  ok({ content: scenario.at ? '截止周五' : '截止周四' });
else if (path === '/open-apis/drive/v1/files/Doc123/comments') {
  const reply = (id, user, text) => ({
    reply_id: id,
    user_id: user,
    create_time: Math.floor(scenario.at / 1000),
    content: {
      elements: [{ type: 'text_run', text_run: { text }, person: null, docs_link: null }],
    },
  });
  ok({
    has_more: false,
    items: scenario.at
      ? [
          {
            comment_id: 'c1',
            quote: '上线前回归',
            has_more: false,
            reply_list: {
              replies: [
                reply('r1', 'ou_self', '海外环境验过了吗？'),
                reply('r2', 'ou_peer', '明天中午前给结果。'),
              ],
            },
          },
        ]
      : [],
  });
} else throw new Error('unexpected fixture command: ' + [service, action, path].join(' '));
