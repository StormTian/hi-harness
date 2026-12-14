import type { OpenClawBridgePluginInput } from '@hi-harness/harness-driver-openclaw/contract';
import type {
  GatewayHandler,
  OpenClawBridgeApi,
} from '@hi-harness/harness-driver-openclaw/contract';
export type {
  OpenClawBridgeApi,
  OpenClawBridgeNative,
} from '@hi-harness/harness-driver-openclaw/contract';
import {
  bridgeRequest,
  canonical,
  createBridgeToolExtension,
  type Snapshot,
} from '@hi-harness/harness-adapter/driver';
import {
  createOpenClawPlugin,
  type OpenClawPluginApi,
  type NativeTool,
  type NativeContext,
} from './openclaw.js';

export function createOpenClawBridgePlugin({
  connection,
  tools,
  native,
}: OpenClawBridgePluginInput): (api: OpenClawBridgeApi) => void {
  const catalog = structuredClone(tools);
  // Gateway and agent registries can register this exported plugin more than once.
  // null retains a released managed identity; it must never fall back to native defaults.
  const sessions = new Map<string, Snapshot | null>();
  if (native) {
    const declarations = (native.extension.tools ?? []).map(
      ({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      }),
    );
    // Only the host's reserved event tools can follow the native catalog. Accept the
    // submit-only tail from older hosts during an upgrade.
    const extras = tools.slice(declarations.length).map((tool) => tool.name);
    const dispatchOnly =
      extras[0] === 'events_submit_routes' &&
      (extras.length === 1 || (extras.length === 2 && extras[1] === 'events_read_material')) &&
      !declarations.some((tool) => extras.includes(tool.name));
    const managed = dispatchOnly ? tools.slice(0, declarations.length) : tools;
    if (canonical(declarations) !== canonical(managed))
      throw new Error('Native and managed tool catalogs differ');
  }
  const nativePlugin = native
    ? createOpenClawPlugin({
        extension: native.extension,
        options: {
          ...(native.bindings ? { bindings: native.bindings } : {}),
          ...(native.availability ? { availability: native.availability } : {}),
        },
      })
    : undefined;
  // This Gateway version requires registration itself to be synchronous.
  return (api) => {
    let active = false;
    const nativeTools = new Map<string, (context: NativeContext) => NativeTool | null>();
    const nativeHooks = new Map<string, Parameters<OpenClawPluginApi['on']>[1]>();
    nativePlugin?.({
      registerTool(factory, { name }) {
        nativeTools.set(name, factory);
      },
      on(name, handler) {
        nativeHooks.set(name, handler);
      },
    });
    const unavailable = (respond: GatewayHandler['respond']) => {
      respond(false, undefined, { code: 'INVALID_REQUEST', message: 'Native extension inactive' });
    };
    api.registerGatewayMethod(
      'harness.describe',
      async ({ respond }) => {
        if (!active) return unavailable(respond);
        respond(true, { origin: connection.url, tools: catalog });
      },
      { scope: 'operator.read' },
    );
    api.registerGatewayMethod(
      'harness.bind',
      async ({ params, respond }) => {
        if (!active) return unavailable(respond);
        try {
          const id = params?.sessionId;
          const key = params?.sessionKey;
          if (typeof id !== 'string' || typeof key !== 'string')
            throw new Error('Invalid native binding');
          const snapshot = await bridgeRequest<(Snapshot & { nativeId: string }) | null>(
            connection,
            '/sessions/' + encodeURIComponent(id),
          );
          const alias = await bridgeRequest<(Snapshot & { nativeId: string }) | null>(
            connection,
            '/sessions/' + encodeURIComponent(key),
          );
          if (!snapshot || snapshot.nativeId !== id || alias?.nativeId !== id)
            throw new Error('Missing or mismatched binding');
          if (!active) return unavailable(respond);
          // Persist classification so a plugin restart cannot reopen a managed session
          // with the broader native defaults. Managed callbacks use their own SDK host.
          for (const sessionId of [id, key])
            native?.bindings?.claim(
              {
                harness: 'openclaw',
                extensionId: native.extension.id,
                sessionId,
                fingerprint: snapshot.fingerprint,
              },
              true,
            );
          sessions.set(id, snapshot);
          sessions.set(key, snapshot);
          respond(true, { fingerprint: snapshot.fingerprint });
        } catch {
          respond(false, undefined, {
            code: 'INVALID_REQUEST',
            message: 'Native extension binding rejected',
          });
        }
      },
      { scope: 'operator.write' },
    );
    api.registerGatewayMethod(
      'harness.release',
      async ({ params, respond }) => {
        if (!active) return unavailable(respond);
        for (const value of [params?.sessionId, params?.sessionKey])
          if (typeof value === 'string' && sessions.has(value)) sessions.set(value, null);
        respond(true, { ok: true });
      },
      { scope: 'operator.write' },
    );
    const contextId = (context: NativeContext) => context.sessionId ?? context.sessionKey ?? '';
    const wrapper: OpenClawPluginApi = {
      registerTool(factory, options) {
        api.registerTool((context) => {
          if (!active) return null;
          const id = contextId(context);
          const snapshot = sessions.get(id);
          // Gateway enumerates declarations without a session. Unknown identities use
          // the optional native entry; known managed identities always use their snapshot.
          if (id && !sessions.has(id) && nativePlugin)
            return nativeTools.get(options.name)?.(context) ?? null;
          return !id || snapshot?.tools.some((t) => t.name === options.name)
            ? factory(context)
            : null;
        }, options);
      },
      on(name, handler) {
        if (name === 'before_prompt_build')
          api.on(name, async (event, context) => {
            if (!active) return {};
            const id = contextId(context);
            if (!sessions.has(id) && nativePlugin)
              return nativeHooks.get(name)?.(event, context) ?? {};
            if (sessions.has(id) && !sessions.get(id)) return {};
            await handler(event, context);
            if (!active) return {};
            const snapshot = sessions.get(id);
            return snapshot?.systemPrompt ? { systemPrompt: snapshot.systemPrompt } : {};
          });
        else
          api.on(name, (event, context) => {
            if (!active) return;
            if (name === 'gateway_stop') {
              active = false;
              handler(event, context);
              return nativeHooks.get(name)?.(event, context);
            }
            const id =
              contextId(context) || (typeof event.sessionId === 'string' ? event.sessionId : '');
            if (!sessions.has(id) && nativePlugin) return nativeHooks.get(name)?.(event, context);
            if (sessions.has(id) && !sessions.get(id)) return;
            return handler(event, context);
          });
      },
    };
    createOpenClawPlugin({ extension: createBridgeToolExtension(connection, catalog) })(wrapper);
    active = true;
  };
}
