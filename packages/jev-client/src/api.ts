import type { DecisionHttpConfig } from '@hi-harness/plugin-sdk';

export interface JevConfig extends DecisionHttpConfig {
  model?: string | undefined;
}

export interface JevChoiceInput {
  state: string;
  questions: Readonly<
    Record<string, { instructions: string; criteria: Readonly<Record<string, string>> }>
  >;
}
