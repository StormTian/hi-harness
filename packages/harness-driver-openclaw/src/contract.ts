import type {
  CustomModel,
  ModelSelection,
  Json,
  Observation,
  NativeSessionBindings,
  Snapshot,
  Extension,
} from '@hi-harness/harness-adapter/driver';
import type { BridgeConnection, ExtensionBridge } from '@hi-harness/harness-adapter/driver';
export interface OpenClawDeviceIdentity {
  deviceId: string;
  privateKeyPem: string;
  publicKeyPem: string;
}

export interface OpenClawOptions {
  /** Explicitly registers hi harness-owned providers on this host-owned Gateway. */
  customModels?: readonly CustomModel[];
  model?: ModelSelection;
  url: string;
  token: string;
  agentId?: string;
  timeoutMs?: number;
  bridge?: ExtensionBridge;
  /** Supply a host-owned device identity when required by Gateway policy. */
  deviceIdentity?: OpenClawDeviceIdentity | null;
}

export interface NativeContext {
  sessionId?: string;
  sessionKey?: string;
}
export interface NativeTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, Json>;
  execute(callId: string, input: Json): Promise<{ content: { type: 'text'; text: string }[] }>;
}
export interface OpenClawPluginApi {
  registerTool(
    factory: (context: NativeContext) => NativeTool | null,
    options: { name: string },
  ): void;
  on(
    name: string,
    handler: (event: Record<string, unknown>, context: NativeContext) => unknown,
  ): void;
}
export interface OpenClawPluginOptions {
  availability?: { initial: Snapshot['tools']; refresh(): Promise<Snapshot['tools']> };
  systemPromptMode?: 'append' | 'replace';
  observation?: Observation;
  bindings?: NativeSessionBindings;
}
export interface GatewayHandler {
  params?: Record<string, unknown>;
  respond(ok: boolean, payload?: unknown, error?: { code: string; message: string }): void;
}
export interface OpenClawBridgeApi extends OpenClawPluginApi {
  registerGatewayMethod(
    name: string,
    handler: (request: GatewayHandler) => Promise<void>,
    options: { scope: 'operator.write' | 'operator.read' },
  ): void;
}
export interface OpenClawBridgeNative {
  availability?: OpenClawPluginOptions['availability'];
  extension: Extension;
  bindings?: NativeSessionBindings;
}

export interface OpenClawPluginInput {
  extension: Extension;
  options?: OpenClawPluginOptions;
}
export type OpenClawPlugin = (api: OpenClawPluginApi) => void;

export interface OpenClawBridgePluginInput {
  connection: BridgeConnection;
  tools: Snapshot['tools'];
  native?: OpenClawBridgeNative;
}
export type OpenClawBridgePlugin = (api: OpenClawBridgeApi) => void;

export type HarnessConfiguration = OpenClawOptions;
export interface PluginOptions {
  openclaw: OpenClawPluginInput;
  'openclaw-bridge': OpenClawBridgePluginInput;
}
export interface PluginResults {
  openclaw: OpenClawPlugin;
  'openclaw-bridge': OpenClawBridgePlugin;
}
