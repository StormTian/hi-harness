import React from 'react';
import { createRoot } from 'react-dom/client';
import { hhColors } from '@hi-harness/design-tokens';
import { BackgroundBudgetNotice } from '../src/renderer/pages/models/background-budget';
import { ModelUsagePanel } from '../src/renderer/pages/models/model-usage';
import { SettingsDetailContext } from '../src/renderer/ui/components';
import { SettingsDialog } from '../src/renderer/pages/settings/settings';
import '../src/renderer/app/styles.css';

for (const [name, value] of Object.entries(hhColors))
  document.documentElement.style.setProperty('--' + name, value);
const gateway = new URLSearchParams(location.search).get('gateway') ?? 'http://127.0.0.1:4329';
const request = async (path, body) => {
  const response = await fetch(gateway + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: 'Bearer synthetic-model-usage-acceptance-token',
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw Error('fixture-http-' + response.status);
  return response.json();
};
const load = (query) =>
  request(
    '/v1/model-usage?' +
      new URLSearchParams({ ...query, utcOffsetMinutes: String(query.utcOffsetMinutes) }),
  );
const loadBudget = () => request('/v1/background-budget');
const saveBudget = (value) => request('/v1/background-budget', value);
function App() {
  const [open, setOpen] = React.useState(true);
  const [host, setHost] = React.useState(null);
  React.useEffect(() => {
    const navigate = () => {
      if (location.hash === '#model-usage') setOpen(true);
    };
    window.addEventListener('hashchange', navigate);
    return () => window.removeEventListener('hashchange', navigate);
  }, []);
  return React.createElement(
    SettingsDetailContext.Provider,
    { value: { host, closeSettings: () => setOpen(false) } },
    React.createElement(BackgroundBudgetNotice),
    React.createElement('button', { onClick: () => setOpen(true) }, '打开模型消耗 · 合成数据验收'),
    open &&
      React.createElement(
        SettingsDialog,
        {
          page: 'model-usage',
          extraPages: [],
          onNavigate() {},
          onClose: () => setOpen(false),
          detailHostRef: setHost,
          runtimeCountRef() {},
          storageSpaceAvailable: false,
        },
        React.createElement(ModelUsagePanel, { load, loadBudget, saveBudget }),
      ),
  );
}
createRoot(document.querySelector('#root')).render(React.createElement(App));
