import type { z } from 'zod';
import type {
  CustomModel,
  Extension,
  Json,
  NativeSessionBindings,
  Observation,
} from '@hi-harness/harness-adapter/driver';
import type { BridgeConnection, ExtensionBridge } from '@hi-harness/harness-adapter/driver';

export interface OpenCodeOptions {
  /** Registers hi harness-owned providers on a host-owned server; credentials use native auth storage. */
  customModels?: readonly CustomModel[];
  /** Host-owned OpenCode server; authentication remains host supplied. */
  baseUrl: string;
  directory: string;
  headers?: Readonly<Record<string, string>>;
  model?: { providerID: string; modelID: string };
  timeoutMs?: number;
  bridge?: ExtensionBridge;
}

export interface NativeToolContext {
  sessionID: string;
  callID?: string;
}
export interface OpenCodePluginHooks {
  tool: Record<
    string,
    {
      description: string;
      args: Record<string, z.ZodType>;
      execute(input: Json, context: NativeToolContext): Promise<string>;
    }
  >;
  'chat.message'(input: { sessionID: string }): Promise<void>;
  'experimental.chat.system.transform'(
    input: { sessionID?: string },
    output: { system: string[] },
  ): Promise<void>;
  event(input: {
    event: { type: string; properties?: { info?: { id?: string }; sessionID?: string } };
  }): Promise<void>;
  dispose(): Promise<void>;
}

export interface OpenCodeBridgePluginInput {
  connection: BridgeConnection;
}
export type OpenCodeBridgePlugin = () => Promise<OpenCodePluginHooks>;

export type HarnessConfiguration = OpenCodeOptions;
export interface OpenCodePluginInput {
  extension: Extension;
  observation?: Observation | undefined;
  bindings?: NativeSessionBindings | undefined;
}
export type OpenCodePlugin = () => Promise<OpenCodePluginHooks>;

export interface PluginOptions {
  opencode: OpenCodePluginInput;
  'opencode-bridge': OpenCodeBridgePluginInput;
}
export interface PluginResults {
  opencode: OpenCodePlugin;
  'opencode-bridge': OpenCodeBridgePlugin;
}
