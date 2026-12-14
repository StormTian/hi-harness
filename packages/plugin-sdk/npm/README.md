# @hi-harness/plugin-sdk

Author an npm plugin for hi harness with typed access to the Runtime. Install with `npm install @hi-harness/plugin-sdk`.

```ts
import { defineExtension } from '@hi-harness/plugin-sdk';

export default defineExtension({
  manifest: {
    id: 'example-clock',
    kind: 'extension',
    version: '1.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: ['tools:register'],
  },
  async create(ctx) {
    ctx.tools.register(
      { name: 'utc_now', description: 'Read UTC time', inputSchema: { type: 'object' } },
      async () => ({ utc: new Date().toISOString() }),
    );
  },
});
```

Set `hhPlugin.kind` to `extension` and `hhPlugin.entry` to the compiled JavaScript entry in your plugin's `package.json`. Match the package and manifest versions. Use `defineChannel` for a channel and import `PluginUiModule` as a type from `@hi-harness/plugin-sdk/browser` for a UI. The helpers return the supplied definition unchanged. Plain JavaScript plugins can continue to export the definition directly.

See the [plugin author guide](https://github.com/hi-harness/hi-harness/blob/main/docs/developers/plugin.md) for installation, permissions and lifecycle examples.
