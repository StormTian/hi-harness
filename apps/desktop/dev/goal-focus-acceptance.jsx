import { preserveNewerGoals, useGoalPages } from '../src/renderer/pages/goals/goal-pages';
import { GoalRuntimeDetail } from '../src/renderer/app/App';
import { ItemsPage } from '../src/renderer/pages/goals/items-page';
import { client } from '../src/renderer/host/chat-client';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import '../src/renderer/app/styles.css';
import '../src/renderer/pages/chat/cards/card-tabs.css';
import '../src/renderer/ui/dialog-layout.css';
import { IdeaPreview } from '../src/renderer/pages/ideas/idea-preview';
import '../src/renderer/pages/ideas/ideas.css';
import { GoalUpdatesPanel } from '../src/renderer/pages/goals/goal-updates';
import { GoalRules } from '../src/renderer/pages/goals/goal-detail';
import { GoalWorkspace } from '../src/renderer/pages/goals/goal-workspace';
import { GoalDetailFrame, GoalPage } from '../src/renderer/pages/goals/goal-page';

const goals = [
  { goalId: 'one', title: 'First goal', state: 'active' },
  { goalId: 'two', title: 'Second goal', state: 'active' },
];

function Goals() {
  const [selectedId, setSelectedId] = useState('');
  const [task, setTask] = useState(false);
  const [chat, setChat] = useState(false);
  const goal = goals.find((item) => item.goalId === selectedId);
  return (
    <GoalPage
      goals={goals}
      loaded
      error=""
      actions={() => null}
      onOpen={setSelectedId}
      selectedId={selectedId}
      detail={
        goal && (
          <GoalDetailFrame
            key={goal.goalId}
            inline
            title={task ? 'Task detail' : goal.title}
            onBack={task ? () => setTask(false) : undefined}
            focusTitleOnOpen
            onClose={() => setSelectedId('')}
          >
            <GoalWorkspace
              conversation={{
                active: chat,
                unread: goal.goalId === 'one' && !chat,
                onChange: setChat,
                view: () => (
                  <div className="chat-view">
                    <div className="composer-dock">
                      <textarea aria-label="Draft" />
                    </div>
                  </div>
                ),
              }}
              heading={{
                goal: {
                  ...goal,
                  description: 'A short description',
                  updatedAt: new Date().toISOString(),
                },
                onBack: () => setSelectedId(''),
              }}
              tasks={
                <>
                  <div style={{ height: 1200 }} />{' '}
                  <button data-task-link onClick={() => setTask(true)}>
                    Detail action
                  </button>
                </>
              }
              taskCount={goal.goalId === 'one' ? '1 / 2' : ''}
              ruleCount={goal.goalId === 'one' ? 1 : 0}
              rules={<GoalRules goal={{ ...goal, revision: 1, rules: ['Rule body'] }} />}
              activityCount={goal.goalId === 'one' ? '3' : ''}
              activity={(showTasks) => (
                <button onClick={showTasks}>
                  {goal.goalId === 'one' ? 'Activity body' : 'No updates yet'}
                </button>
              )}
            />
          </GoalDetailFrame>
        )
      }
    />
  );
}

const root = createRoot(document.getElementById('root'));
flushSync(() => root.render(<Goals />));

const rows = document.querySelectorAll('.goal-page-row');
if (rows.length !== goals.length) throw new Error('Expected both goal rows');
const narrow = window.innerWidth <= 680;
if (rows[0].getAttribute('aria-current') !== 'true' || document.querySelector('.goal-starters'))
  throw new Error('A nonempty list should open the first goal on entry');
for (const row of rows) {
  if (row !== rows[0]) {
    row.focus();
    flushSync(() => row.click());
  }
  const header = document.querySelector('.goal-page-detail-head');
  if (Boolean(row.getClientRects().length) === narrow)
    throw new Error('Goal list visibility does not match the window width');
  if (document.activeElement !== header.querySelector('h2'))
    throw new Error('Heading did not receive focus');
  const toggle = document.querySelector('.goal-toggle-activity');
  const expectedBody = row === rows[0] ? 'Activity body' : 'No updates yet';
  if (row === rows[1] && document.querySelector('.goal-tabs small'))
    throw new Error('Zero counts should be hidden');
  if (!narrow && (!toggle || !document.body.innerText.includes(expectedBody)))
    throw new Error('All goals must have a progress panel');
  if (toggle) {
    flushSync(() => toggle.click());
    if (
      document.body.innerText.includes(expectedBody) ||
      !document.body.innerText.includes('Detail action')
    )
      throw new Error('Hiding activity must keep tasks visible');
    const progress = document.querySelectorAll('.goal-tabs [role="tab"]')[4];
    if (progress.querySelector('small')?.textContent !== (row === rows[0] ? '3' : undefined))
      throw new Error('Moving progress into tabs should retain the report count');
    const firstTab = document.querySelector('.goal-tabs [role="tab"]');
    firstTab.focus();
    flushSync(() =>
      firstTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })),
    );
    if (document.activeElement !== progress) throw new Error('End did not move focus to progress');
    if (
      progress.getAttribute('aria-selected') !== 'true' ||
      !document.body.innerText.includes(expectedBody)
    )
      throw new Error('Collapsed activity should be available as a tab');
    flushSync(() => document.querySelector('.goal-activity button').click());
    if (!document.body.innerText.includes('Detail action'))
      throw new Error('Opening a task from progress should return to the task list');
    flushSync(() => toggle.click());
    if (!document.body.innerText.includes(expectedBody)) throw new Error('Activity did not reopen');
  }
  if (document.querySelector('.goal-brief button'))
    throw new Error('Short text should not be truncated');
  const [tasks, conversation, rules] = document.querySelectorAll('.goal-tabs button');
  if (Boolean(conversation.querySelector('.unread-dot')) !== (row === rows[0]))
    throw Error('Conversation tab did not reflect this goal’s unread status');
  const input = document.querySelector('textarea');
  const panel = document.querySelector('.goal-task-panel');
  panel.scrollTop = panel.scrollHeight;
  if (
    panel.querySelector('button').getBoundingClientRect().bottom > input.getBoundingClientRect().top
  )
    throw Error('The composer hides the last task');
  input.value = 'Follow up';
  flushSync(() => conversation.click());
  if (
    conversation.getAttribute('aria-selected') !== 'true' ||
    conversation.querySelector('.unread-dot') ||
    !panel.hidden ||
    document.body.innerText.includes('Detail action')
  )
    throw new Error('Conversation did not replace the task list');
  flushSync(() => rules.click());
  if (
    rules.getAttribute('aria-selected') !== 'true' ||
    !document.body.innerText.includes('Rule body')
  )
    throw new Error('The rules tab did not open');
  flushSync(() => tasks.click());
  if (input !== document.querySelector('textarea') || input.value !== 'Follow up')
    throw new Error('Switching tabs lost the draft');
  const openTask = () => flushSync(() => document.querySelector('button[data-task-link]').click());
  openTask();
  const taskBack = () => document.querySelector('.goal-task-navigation button');
  if (document.activeElement !== taskBack() || !document.body.innerText.includes('Task detail'))
    throw Error('Missing task navigation');
  flushSync(() => taskBack().click());
  if (taskBack()) throw Error('Click did not return to the goal');
  openTask();
  flushSync(() =>
    taskBack().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  if (taskBack()) throw Error('Escape did not return to the goal');
  const back = header.querySelector('.goal-heading-back');
  if (!narrow) {
    if (back) throw new Error('Wide layouts must not offer Back');
    continue;
  }
  back.focus();
  flushSync(() => back.click());
  if (document.activeElement !== row) throw new Error('Back did not restore the selected row');
}

async function verifyWorkspace() {
  const now = new Date().toISOString();
  const goal = {
    ...goals[0],
    description: 'Weekly plan',
    revision: 1,
    updatedAt: now,
    rules: ['Weekly report'],
  };
  const item = {
    taskId: 'review',
    goalId: goal.goalId,
    worker: 'agent',
    revision: 1,
    title: 'Review',
    description: 'Checklist',
    blockedBy: [],
    dependsOn: [],
    doneWhen: [],
    state: 'open',
    createdAt: now,
    updatedAt: now,
  };
  const pending = {
    ...item,
    taskId: 'proposal',
    state: 'awaiting_confirmation',
    confirmation: {
      confirmationId: 'answer',
      question: 'Ready?',
      recommendation: 'Release',
      context: 'Checks passed',
      nextAction: 'Publish',
    },
  };
  const report = {
    updateId: 'first',
    seq: 12,
    goalId: goal.goalId,
    goalTitle: goal.title,
    publishedAt: now,
    title: 'Result',
    preview: 'Short preview',
    hasDetail: true,
    kind: 'update',
    emoji: '📌',
  };
  const page = (items) => ({ items });
  let olderRequests = 0;
  Object.assign(client, {
    goal: async () => goal,
    progress: async () => ({ ...page([]), scopeApplied: 'goal_only' }),
    goalUpdatesFeedV2: async ({ goalId, cursor }) => {
      if (goalId !== goal.goalId) return page([]);
      if (cursor === 'older') {
        if (++olderRequests === 1) throw Error('Offline');
        return page(
          Array.from({ length: 5 }, (_, index) => ({
            ...report,
            seq: 9 - index,
            updateId: 'older-' + index,
            title: 'Older update',
          })),
        );
      }
      return {
        items: [
          report,
          { ...report, seq: 11, updateId: 'second', taskId: item.taskId, taskTitle: item.title },
          { ...report, seq: 10, updateId: 'third' },
        ],
        latestSeq: 12,
        totalCount: 8,
        nextCursor: 'older',
      };
    },
    schedules: async () =>
      page(
        ['first', 'second'].map((scheduleId) => ({
          scheduleId,
          version: 1,
          source: { goalId: goal.goalId },
          target: { type: 'goal_session', id: 'session' },
          state: 'active',
          timezone: 'UTC',
          instruction: 'Review tasks',
          rule: { kind: 'cron', expression: '0 9 * * *' },
        })),
      ),
    previewGoalSchedule: async () => ({ upcoming: [] }),
    goalScheduleRuns: async () => page([]),
    taskCounts: async () =>
      page([item, pending].map(({ worker, state }) => ({ state, worker, count: 1 }))),
    tasks: async () => page([item, pending]),
    task: async () => pending,
    allTasks: async (_cursor, _limit, _filter, { state }) =>
      page(state === pending.state ? [pending] : []),
  });
  const find = (selector) => document.querySelector(selector);
  async function waitFor(selector) {
    for (let i = 0; i < 100 && !find(selector); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    const element = find(selector);
    if (!element) throw Error('Missing ' + selector);
    return element;
  }
  const click = (selector) => flushSync(() => find(selector).click());
  const response = Promise.withResolvers();
  const load = () => response.promise;
  function PendingList() {
    const { items, setItems, loading } = useGoalPages(load, undefined, true, preserveNewerGoals);
    return (
      <button
        data-loaded={!loading}
        onClick={() => setItems([{ ...goal, revision: 2, title: 'Saved' }])}
      >
        {items[0]?.title}
      </button>
    );
  }
  const drafts = new Map();
  function Workspace({ latestDelta }) {
    const [id, select] = useState('');
    return (
      <GoalDetailFrame
        inline
        fromItems
        title={goal.title}
        onClose={() => {
          throw Error('Closed the workspace behind a dialog');
        }}
      >
        <GoalRuntimeDetail
          latestDelta={latestDelta}
          goalId={goal.goalId}
          state={goal.state}
          agentName="Sam"
          conversation={{
            heading: {},
            drafts,
            active: false,
            unread: false,
            view: () => null,
            onChange: () => {},
          }}
          activeTaskId={id}
          onSelectTask={(task) => select(task.taskId)}
          onActiveTaskTitleChange={() => {}}
          onBackToGoal={() => select('')}
        />
      </GoalDetailFrame>
    );
  }
  flushSync(() => root.render(<PendingList />));
  click('button[data-loaded=false]');
  response.resolve(page([goal]));
  const saved = await waitFor('button[data-loaded=true]');
  if (saved.textContent !== 'Saved') throw Error('An older list response replaced the saved goal');
  const renderWorkspace = (latestDelta) =>
    flushSync(() =>
      root.render(
        <div style={{ display: 'grid', height: '100vh' }}>
          <Workspace latestDelta={latestDelta} />
        </div>,
      ),
    );
  renderWorkspace();
  await waitFor('button.goal-complete');
  if (
    !find('.goal-page-detail-head h2 button') ||
    !find('.goal-tabs small')?.textContent.includes('0 / 2')
  )
    throw Error('Missing inline goal editor or completion count');
  const progressTab = '.goal-tabs button:nth-child(5)';
  const verifyCount = (expected) => {
    const counter = find(progressTab) ? progressTab + ' small' : '.goal-timeline-heading small';
    if (find(counter)?.textContent !== String(expected))
      throw Error('Expected the goal progress total to be ' + expected);
  };
  await waitFor(find(progressTab) ? progressTab + ' small' : '.goal-timeline-heading small');
  verifyCount(8);
  if (find(progressTab)) click(progressTab);
  await waitFor('.workspace-feed .progress-read');
  if (!find('.workspace-source.overall') || !find('button.workspace-source'))
    throw Error('Missing progress sources');
  const retry = await waitFor('.goal-activity .update-load-more-btn');
  if (
    olderRequests !== 1 ||
    document.querySelectorAll('.workspace-feed .progress-row').length !== 3
  )
    throw Error('Loading older reports should pause on error');
  verifyCount(8);
  flushSync(() => retry.click());
  await waitFor('.workspace-feed .progress-row[data-update-id=older-4]');
  if (
    olderRequests !== 2 ||
    document.querySelectorAll('.workspace-feed .progress-row').length !== 8
  )
    throw Error('Retry should append all five older reports');
  verifyCount(8);
  const fresh = { ...report, seq: 13, updateId: 'fresh' };
  renderWorkspace({
    seq: 14,
    items: [report, fresh, { ...fresh, seq: 14, goalId: 'another', updateId: 'other' }],
  });
  await waitFor('.workspace-feed .progress-row[data-update-id=fresh]');
  verifyCount(9);
  renderWorkspace({ seq: 15, items: [fresh] });
  verifyCount(9);
  click('.goal-tabs button');
  click('button.goal-complete');
  const dialog = await waitFor('dialog.completion-check');
  const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  flushSync(() => dialog.querySelector('button').dispatchEvent(escape));
  if (escape.defaultPrevented) throw Error('Workspace intercepted dialog Escape');
  click('.completion-actions button');
  if (find('.goal-schedules .schedule-item button'))
    throw Error('Schedules loaded before opening the tab');
  click('.goal-tabs button:nth-child(3)');
  click('.goal-rule-edit');
  const editor = await waitFor('dialog[open].goal-rule-dialog textarea');
  if (editor.value !== goal.rules[0] || !find('.goal-rule-text'))
    throw Error('Editing must open the rule in a dialog over the list');
  click('.goal-rule-dialog .detail-head-actions button');
  click('.goal-tabs button:nth-child(4)');
  await waitFor('.goal-schedules .schedule-item button');
  if (find('.goal-toggle-activity[aria-expanded=true]')) click('.goal-toggle-activity');
  const tabCounts = () =>
    [...document.querySelectorAll('.goal-tabs small')].map((count) =>
      count.getBoundingClientRect().width ? count.textContent : '',
    );
  const counts = tabCounts();
  if (counts.length !== 3 || counts.some((value) => !value)) throw Error('Missing tab counts');
  click('.goal-schedules .schedule-item button');
  function verifyDetail(row, panel) {
    if (tabCounts().join() !== counts.join()) throw Error('Detail lost a tab count');
    const detail = find(panel).closest('.goal-side');
    const selection = find(row);
    if (!detail?.getClientRects().length || !selection?.matches('[aria-current=true]'))
      throw Error('Expected selection and corresponding details');
    if (
      !narrow &&
      (!selection.getClientRects().length ||
        selection.getBoundingClientRect().right > detail.getBoundingClientRect().left)
    )
      throw Error('Detail did not open beside its list');
  }
  verifyDetail('.schedule-item button', '.workspace-schedule');
  if (!narrow) {
    click('.workspace-schedule .sheet-actions');
    const toggle = '.workspace-schedule [role=switch]';
    click(toggle);
    const [, other] = document.querySelectorAll('.goal-schedules .schedule-item button');
    flushSync(() => other.click());
    if (find(toggle)) throw Error('Editing leaked into the next schedule');
    click('.goal-schedules .schedule-item button');
    if (find(toggle)?.getAttribute('aria-checked') !== 'false')
      throw Error('Switching schedules lost the pending change');
    click('.workspace-schedule .detail-actions button');
    click('.workspace-schedule .sheet-actions');
    if (find(toggle)?.getAttribute('aria-checked') !== 'true')
      throw Error('Cancelling did not discard the schedule draft');
    click('.workspace-schedule .detail-actions button');
  }
  click('.workspace-schedule .workspace-return');
  if (!find('.schedule-item button').getClientRects().length || find('.workspace-schedule'))
    throw Error('Closing the schedule must keep its list open');
  click('.goal-tabs button');
  if (!find('button.goal-complete')?.getClientRects().length)
    throw Error('Returning from a schedule lost the task list');
  click('.goal-task-row[data-state=open]');
  await waitFor('.workspace-sheet .sheet-nav');
  verifyDetail('.goal-task-row[data-state=open]', '.workspace-sheet');
  if (!find('.goal-workspace .workspace-sheet')) throw Error('Task replaced the workspace');
  click('.workspace-sheet .workspace-return');
  click('.goal-detail-tasks .goal-add-task');
  await waitFor('.goal-workspace .workspace-sheet .sheet-title');
  const items = (state) => (
    <ItemsPage goals={[{ ...goal, state }]} agentName="Sam" active scopeKey="qa" />
  );
  flushSync(() => root.render(items('active')));
  const requestChanges = await waitFor('.item-row .item-actions button');
  const actionStyle = getComputedStyle(requestChanges.closest('.item-actions'));
  const hover = matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (hover && (actionStyle.opacity !== '0' || actionStyle.pointerEvents !== 'none'))
    throw Error('Idle confirmation actions should stay hidden until hover or keyboard focus');
  requestChanges.focus();
  if (actionStyle.opacity !== '1' || actionStyle.pointerEvents === 'none')
    throw Error('Keyboard users must be able to reach confirmation actions');
  requestChanges.blur();
  if (hover && actionStyle.opacity !== '0')
    throw Error('Confirmation actions remained visible after focus left the row');
  click('.item-row .item-actions button');
  await waitFor('.task-revision-popover textarea');
  if (
    !find('.item-detail-scroll .task-confirmation') ||
    document.querySelectorAll('.task-revision-popover').length !== 1
  )
    throw Error('Revision must open exactly one editor alongside the proposal');
  click('.task-revision-popover .pill');
  flushSync(() => root.render(items('cancelled')));
  if (find('.item-actions button')) throw Error('Ended goal still accepts responses');

  client.previewIdea = async () => ({ draft: 'A long plan. '.repeat(800) });
  flushSync(() =>
    root.render(
      <IdeaPreview
        idea={{ id: 'daily-plan', pluginId: 'hh-ideas' }}
        title="Plan today"
        onClose={() => {}}
      />,
    ),
  );
  await waitFor('.idea-preview .idea-message p');
  const preview = find('.idea-preview-body');
  const action = find('.idea-detail-actions button');
  if (
    !preview.clientHeight ||
    preview.scrollHeight <= preview.clientHeight ||
    action.getBoundingClientRect().bottom > window.innerHeight ||
    action.disabled
  )
    throw Error('The idea preview needs a scrollable message and a visible action');
}
function verifyProgressEmptyStates() {
  let ideasOpened = 0;
  for (const filtered of [false, true]) {
    flushSync(() =>
      root.render(
        <section className="page card-tab updates-page" style={{ height: '75vh' }}>
          <div className="card-tab-surface">
            <header className="card-tab-header progress-header">
              <h1>Progress</h1>
              <button type="button">Filter</button>
            </header>
            <GoalUpdatesPanel
              feed={{ items: [], loading: false }}
              filtered={filtered}
              onTask={() => {}}
              onGoal={() => true}
              onIdeas={() => ideasOpened++}
            />
          </div>
        </section>,
      ),
    );
    const page = document.querySelector('.updates-page');
    const header = page.querySelector('.progress-header');
    const empty = page.querySelector('.ui-empty-state');
    const centerX = (rect) => (rect.left + rect.right) / 2;
    const targetX = centerX(page.getBoundingClientRect());
    const title = empty.querySelector('h3');
    if (Math.abs(centerX(title.getBoundingClientRect()) - targetX) > 1)
      throw Error('The progress empty state is offset from the content center');
    if (
      empty.getBoundingClientRect().height <
      (page.getBoundingClientRect().bottom - header.getBoundingClientRect().bottom) * 0.8
    )
      throw Error('The progress empty state should fill the space below the header');
    const action = empty.querySelector('button');
    if (Boolean(action) === filtered)
      throw Error('Only the unfiltered empty state should offer an Ideas action');
    action?.click();
  }
  if (ideasOpened !== 1) throw Error('The empty state should open Ideas');
}
verifyWorkspace().then(() => {
  verifyProgressEmptyStates();
  document.body.dataset.verification = 'passed';
});
