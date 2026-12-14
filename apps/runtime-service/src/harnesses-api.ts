import type { RequestContext } from '@hi-harness/contracts';
import type {
  Harness,
  HarnessOptions,
  RunResult,
  TokenUsage,
  ShellEnvironment,
} from '@hi-harness/harness-adapter';
import type {
  RuntimeHostOptions,
  RuntimeProfileConfiguration as HostProfile,
  ConfiguredRuntimeHost,
} from '@hi-harness/runtime';

type BuiltDriver<K extends string> = K extends keyof HarnessOptions
  ? { kind: K; options: Omit<HarnessOptions[K], 'bridge'> }
  : never;

/** Trusted distribution settings; raw vendor options never enter Runtime Host. */
export interface RuntimeProfileConfiguration
  extends Omit<
    HostProfile,
    | 'create'
    | 'nativeInference'
    | 'resourceEndpoint'
    | 'artifactRoot'
    | 'desktopDefaultConnection'
    | 'boundToolOrigin'
  > {
  requireConnection?: boolean;
  /** Awaited before connecting to a background-starting local managed harness. */
  waitUntilReady?(): Promise<void>;
  /** True while a background-starting local managed harness has not finished booting yet. */
  isStarting?(): boolean;
  driver:
    | {
        /** Adapter supplied by trusted application composition. */
        kind: 'registered';
        create(
          context: RequestContext,
          tools: import('@hi-harness/harness-adapter').Snapshot['tools'],
          nativeSession: boolean,
        ): Harness;
      }
    | (BuiltDriver<'pi'> & { historyDirectory?: string })
    | BuiltDriver<'antigravity'>
    | BuiltDriver<'claude-code'>
    | (BuiltDriver<'codex'> & {
        /** Trusted host override for the history reader only. */
        historyHome?: string;
      })
    | BuiltDriver<'openclaw' | 'opencode' | 'dsh'>;
}
export interface RuntimeHarnessOptions extends RuntimeHostOptions {
  harnessInstallations?: import('./api.js').RuntimeServiceDependencies['harnessInstallations'];
  profiles: readonly RuntimeProfileConfiguration[];
  shellEnvironment?: (context: RequestContext) => ShellEnvironment;
  completeInference(
    harness: Harness,
    input: {
      prompt: string;
      signal: AbortSignal;
      model?: string;
      provider?: string;
      reasoningEffort?: string;
    },
    onUsage: (usage: TokenUsage) => void,
  ): Promise<RunResult>;
}
export type RuntimeHarnessHost = ConfiguredRuntimeHost & {
  registerHarnessProfile(profile: RuntimeProfileConfiguration): void;
  isProfileStarting?(profileId: string): boolean;
};
export interface NativeRuntimeConnection {
  definition: import('@hi-harness/runtime').RuntimeExtensionDefinition;
  url: string;
  token: string;
  agentId?: string;
  bindingsDirectory: string;
  registeredTools?: import('@hi-harness/runtime').RuntimeExtensionDefinition['tools'];
  openClawBridge?: import('@hi-harness/harness-adapter').BridgeConnection;
  openCodeBridge?: import('@hi-harness/harness-adapter').BridgeConnection;
}
