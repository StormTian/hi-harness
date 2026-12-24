import { ChatView } from '../src/renderer/pages/chat/chat.js';
import { client } from '../src/renderer/host/chat-client.js';

const profileId = 'selected-dsh';
const source = {
  id: 'dsh:' + profileId,
  label: 'DeepSeek Harness',
  profileId,
  searchable: true,
};
const frozenId = 'a'.repeat(64);
const contextText = 'A decision recorded in the archived conversation';
let sent;
const archive = {
  id: 'archived',
  title: 'Archived session',
  project: { id: '/p/archive', name: 'archive' },
};

export function configureDshReferenceChat(purpose) {
  const chat = {
    conversationId: 'fixture-' + purpose,
    kind: 'dsh',
    profileId,
    purpose,
    model: { id: 'fixture' },
    messages: [],
    events: [],
    runs: [],
    status: 'succeeded',
    canSend: true,
  };
  Object.assign(client, {
    profiles: async () => [{ profileId, kind: 'dsh', availability: 'ready' }],
    models: async () => [{ id: 'fixture', name: 'Fixture model' }],
    watch: () => ({ close() {}, refresh() {} }),
    get: async () => chat,
    referenceSources: async () => [
      { ...source, id: 'dsh:other', profileId: 'other', label: 'Other profile' },
      source,
    ],
    referenceSessions: async ({ sourceId, cursor }) => {
      if (sourceId !== source.id) throw Error('Unexpected profile');
      return cursor === 'older'
        ? { items: [archive] }
        : {
            items: [
              {
                id: 'recent',
                title: 'Recent session',
                project: { id: '/p/current', name: 'current' },
              },
            ],
            nextCursor: 'older',
          };
    },
    send: async (conversationId, text, _clientMessageId, displayText, references) => {
      sent = { conversationId, text, displayText, references };
      return chat;
    },
    prepareReference: async ({ sourceId, id }) => {
      if (sourceId !== source.id || id !== archive.id) throw Error('Unexpected selected session');
      return {
        id: frozenId,
        sourceId,
        sourceLabel: source.label,
        title: archive.title,
        contextText,
      };
    },
  });
  return chat;
}

export function DshReferenceChat({ chat, hidden }) {
  return (
    <ChatView
      initialChat={chat}
      hidden={hidden}
      agentName="Fixture"
      harnessRevision={0}
      modelSettingsRevision={0}
      onOpenSettings={() => {}}
    />
  );
}

export async function verifyDshReferences(waitFor, changeLanguage, purpose) {
  (await waitFor(() => document.querySelector('.composer-add:not(:disabled)'))).click();
  const more = await waitFor(() => document.querySelector('.chat-reference-more button'));
  if (
    !more.getAttribute('aria-label').includes('DeepSeek Harness') ||
    document.querySelectorAll('.chat-reference-more button').length !== 1
  )
    throw Error('The chat must show the selected DSH profile');
  more.click();
  const drawer = await waitFor(() => document.querySelector('dialog[open].reference-library'));
  await waitFor(
    () =>
      drawer.textContent.includes('引用历史会话') && drawer.textContent.includes('Recent session'),
  );
  await changeLanguage('en');
  await waitFor(() => drawer.textContent.includes('Reference past chats'));
  drawer.querySelector('.reference-library-more').click();
  const row = await waitFor(() =>
    [...drawer.querySelectorAll('input[type=checkbox]')].find((el) =>
      el.getAttribute('aria-label')?.includes(archive.title),
    ),
  );
  const projects = [...drawer.querySelectorAll('.reference-library-project')].map((el) =>
    el.textContent.trim(),
  );
  if (projects.join(',') !== 'current,archive') throw Error('Wrong project headings: ' + projects);
  row.click();
  (await waitFor(() => drawer.querySelector('footer button:not(:disabled)'))).click();
  await waitFor(() =>
    document
      .querySelector(`[data-reference-id="${frozenId}"]`)
      ?.textContent.includes(archive.title),
  );
  (await waitFor(() => document.querySelector('button.send:not(:disabled)'))).click();
  await waitFor(() => sent);
  if (
    sent.conversationId !== 'fixture-' + purpose ||
    sent.references[0]?.id !== frozenId ||
    !sent.text.includes(contextText) ||
    sent.displayText.includes(contextText)
  )
    throw Error('The reference text did not reach the active chat');
}
