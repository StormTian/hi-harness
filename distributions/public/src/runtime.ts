import { configureBrowserPlugin, localBrowser } from './browser-connection.js';
import { runRuntimeService } from '@hi-harness/runtime-service/main';
import { pluginCatalog } from './index.js';
process.env['HH_PLUGIN_CATALOG'] = pluginCatalog;
runRuntimeService({
  configurePlugin: configureBrowserPlugin,
  localBrowser,
});
