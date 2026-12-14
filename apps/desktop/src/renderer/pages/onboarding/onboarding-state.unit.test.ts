import assert from 'node:assert/strict';
import test from 'node:test';
import type { AccountSessionView } from '@hi-harness/contracts';
import { onboardingApplications, onboardingKey, readOnboarding } from './onboarding-state.js';

test('setup offers Windows notifications before the first connection only when both host and catalog support it', () => {
  const windows = { pluginId: 'windows-notifications' };
  const feishu = { pluginId: 'feishu' };
  const dingtalk = { pluginId: 'dingtalk' };
  const catalog = [feishu, { pluginId: 'another-channel' }, windows, dingtalk];
  assert.deepEqual(onboardingApplications(catalog, windows.pluginId), [windows, feishu, dingtalk]);
  assert.deepEqual(onboardingApplications(catalog), [feishu, dingtalk]);
  assert.deepEqual(onboardingApplications([feishu], windows.pluginId), [feishu]);
});

const session = (accountId: string, agentId: string, tenantId = 'local') =>
  ({ account: { accountId, tenantId }, agent: { agentId } }) as AccountSessionView;
test('onboarding progress is isolated by tenant, account and PA; existing users are not enrolled', () => {
  const values = new Map<string, string>();
  const store = { getItem: (key: string) => values.get(key) ?? null };
  const key = onboardingKey(session('alice', 'first'));
  assert.equal(readOnboarding(store, key), undefined);
  values.set(key, 'agent');
  assert.equal(readOnboarding(store, key), 'agent');
  for (const other of [
    session('bob', 'first'),
    session('alice', 'second'),
    session('alice', 'first', 'other'),
  ])
    assert.equal(readOnboarding(store, onboardingKey(other)), undefined);
  values.set(key, 'guide');
  assert.equal(readOnboarding(store, key), 'guide');
  values.set(key, 'dismissed');
  assert.equal(readOnboarding(store, key), 'dismissed');
});
test('invalid stored UI state is not interpreted as completion or new authorization', () => {
  for (const value of ['', 'connected', '{"goal":true}', 'approved', 'null'])
    assert.equal(readOnboarding({ getItem: () => value }, 'key'), undefined);
});
