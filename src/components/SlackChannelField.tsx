import { useState } from 'react';
import { useTranslation } from '../i18n';
import { isChatChannelId } from '../terminal/chatAccess';

const NOT_AN_ID = {
  ko: 'Slack 채널 ID가 아니어서 저장하지 않았습니다. ID는 C, G, D로 시작합니다(예: C01XXXXXX). #general 같은 이름은 쓸 수 없습니다. 채널 조회를 누르면 목록에서 고를 수 있습니다.',
  en: 'Not saved: this is not a Slack channel ID. An ID starts with C, G or D (such as C01XXXXXX). A name such as #general does not work. Use Fetch Channels to pick the channel from a list.',
};

/**
 * A project's Slack channel as free text. Only what the next start would keep is saved
 * (chatLinksFromSaved drops the rest); for anything else the link stays as it was and the field says why.
 */
export function SlackChannelField({ value, placeholder, onSave }: {
  value: string | undefined;
  placeholder: string;
  onSave: (channelId: string | undefined) => void;
}) {
  const { locale } = useTranslation();
  const [bad, setBad] = useState(false);
  return (
    <div style={{ flex: 1 }}>
      <input
        type="text"
        defaultValue={value || ''}
        placeholder={placeholder}
        aria-invalid={bad}
        style={{ width: '100%' }}
        onBlur={(e) => {
          const id = e.target.value.trim();
          const refused = !!id && !isChatChannelId('slack', id);
          setBad(refused);
          if (!refused) onSave(id || undefined);
        }}
      />
      {bad && (
        <span className="setting-description" role="alert" style={{ color: 'color-mix(in srgb, #ef4444 75%, var(--settings-text) 25%)' }}>
          {locale === 'ko' ? NOT_AN_ID.ko : NOT_AN_ID.en}
        </span>
      )}
    </div>
  );
}
