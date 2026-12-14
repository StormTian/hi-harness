import { useState, useEffect } from 'react';
import {
  replyVoices,
  replyTraits,
  ReplyStyleChangeSchema,
  type ReplyVoice,
  type ReplyTrait,
  type ReplyStyle,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { t } from '../../i18n/locale.js';
import { UiSelect } from '../../ui/ui-select.js';
import { Drawer } from '../../ui/components.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { SettingsListRow } from './settings-list-row.js';
import { SettingsFormGroup, SettingsFormLabel, SettingsFormRow } from './settings-form-row.js';
import './assistant-style.css';

const onboardingStyleWarning = 'hh-onboarding-style-unconfirmed';

export function warnOnboardingStyle(afterReload = false) {
  if (afterReload) sessionStorage.setItem(onboardingStyleWarning, '1');
  else window.dispatchEvent(new Event(onboardingStyleWarning));
}

export function OnboardingStyleNotice() {
  const [visible, setVisible] = useState(
    () => sessionStorage.getItem(onboardingStyleWarning) === '1',
  );
  useEffect(() => {
    sessionStorage.removeItem(onboardingStyleWarning);
    const show = () => setVisible(true);
    window.addEventListener(onboardingStyleWarning, show);
    return () => window.removeEventListener(onboardingStyleWarning, show);
  }, []);
  return visible ? (
    <FeedbackToast tone="danger" onDismiss={() => setVisible(false)}>
      {t('agentStyle.unconfirmed')}
    </FeedbackToast>
  ) : null;
}

function voiceOptions() {
  return replyVoices.map((value) => ({
    value,
    label: t(`agentStyle.voice.${value}`),
    detail: t(`agentStyle.detail.${value}`),
  }));
}

function characteristicOptions(trait: ReplyTrait) {
  const defaultOption = {
    value: 'default',
    label: t('agentStyle.level.default'),
    detail: t('agentStyle.levelHint.default'),
  };
  if (trait === 'visual') {
    return [
      defaultOption,
      {
        value: 'minimal',
        label: t('agentStyle.level.minimal'),
        detail: t('agentStyle.levelHint.minimal'),
      },
    ];
  }
  const options = (['more', 'default', 'less'] as const).map((value) =>
    value === 'default'
      ? defaultOption
      : {
          value,
          label: t(`agentStyle.level.${value}`),
          detail: t(`agentStyle.${trait}.${value}`),
        },
  );
  if (trait === 'emoji') {
    options.unshift({
      value: 'every_sentence',
      label: t('agentStyle.emoji.everySentenceLabel'),
      detail: t('agentStyle.emoji.everySentenceHint'),
    });
  }
  return options;
}

export function OnboardingStyleField({
  disabled,
  voice,
  onChange,
}: {
  disabled: boolean;
  voice: ReplyVoice;
  onChange: (voice: ReplyVoice) => void;
}) {
  return (
    <div className="setup-voice-field">
      <UiSelect
        label={t('agentStyle.base')}
        value={voice}
        options={voiceOptions()}
        disabled={disabled}
        selectFromMenuOnly
        onChange={(value) => {
          const selected = replyVoices.find((v) => v === value);
          if (selected) onChange(selected);
        }}
      />
      <p className="voice-sample" aria-live="polite">
        <span>{t('agentStyle.sample')}</span>
        {t(`agentStyle.example.${voice}`)}
      </p>
    </div>
  );
}

export function AssistantStyleSettings() {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ReplyStyle>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setDraft(undefined);
    client.replyStyle().then(
      (value) => {
        if (active) {
          setDraft(value);
          setFailed(false);
        }
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [open]);
  const voice = draft?.voice ?? 'default';
  async function change(key: 'voice' | ReplyTrait, raw: string) {
    const input = ReplyStyleChangeSchema.parse({
      key,
      value: key !== 'voice' && raw === 'default' ? null : raw,
    });
    setSaving(true);
    try {
      setDraft(await client.changeReplyStyle(input));
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <SettingsListRow
        name={t('agentStyle.title')}
        description={t('agentStyle.entryHint')}
        logo={null}
        ready={false}
        rowActionLabel={t(`agentStyle.voice.${voice}`)}
        onOpen={() => setOpen(true)}
      />
      {failed && <FeedbackToast tone="danger">{t('agentStyle.error')}</FeedbackToast>}
      <OverlayPresence>
        {open && (
          <Drawer
            title={t('agentStyle.title')}
            onClose={() => setOpen(false)}
            className="assistant-style-detail"
          >
            <div className="assistant-style-settings">
              <SettingsFormGroup className="settings-general-group">
                <SettingsFormRow
                  label={t('agentStyle.base')}
                  description={t(`agentStyle.example.${voice}`)}
                  action={
                    <UiSelect
                      appearance="compact"
                      label={t('agentStyle.base')}
                      options={voiceOptions()}
                      value={voice}
                      selectFromMenuOnly
                      disabled={!draft || saving}
                      onChange={(value) => void change('voice', value)}
                    />
                  }
                />
              </SettingsFormGroup>
              <SettingsFormLabel as="h3">{t('agentStyle.characteristics')}</SettingsFormLabel>
              <SettingsFormGroup className="settings-general-group">
                {replyTraits.map((trait) => {
                  return (
                    <SettingsFormRow
                      key={trait}
                      label={t(`agentStyle.trait.${trait}`)}
                      description={t(`agentStyle.hint.${trait}`)}
                      action={
                        <UiSelect
                          appearance="compact"
                          label={t(`agentStyle.trait.${trait}`)}
                          options={characteristicOptions(trait)}
                          disabled={!draft || saving}
                          value={draft?.[trait] ?? 'default'}
                          selectFromMenuOnly
                          onChange={(value) => void change(trait, value)}
                        />
                      }
                    />
                  );
                })}
              </SettingsFormGroup>
            </div>
          </Drawer>
        )}
      </OverlayPresence>
    </>
  );
}
