import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chatLinksFromSaved } from '../terminal/chatLinks';
import { SlackChannelField } from './SlackChannelField';

const h = vi.hoisted(() => ({ language: 'en' }));
vi.mock('../config/ConfigContext', () => ({ useConfig: () => ({ config: { language: h.language } }) }));

afterEach(() => {
  cleanup();
  h.language = 'en';
});

/** Type a value over a saved link and leave the field. */
const leaveWith = (value: string) => {
  const onSave = vi.fn();
  render(<SlackChannelField value="C0OTHERCHAN" placeholder="" onSave={onSave} />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
  return { onSave, input };
};

describe('SlackChannelField', () => {
  it.each(['#general', 'general', 'c0testchan', 'C0'])('does not save %s, which the next start would drop, and says so', (value) => {
    expect(chatLinksFromSaved({ slackChannelId: value }).slackChannelId).toBeUndefined();
    const { onSave } = leaveWith(value);
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Not saved');
  });

  it('says it in Korean too', () => {
    h.language = 'ko';
    leaveWith('#general');
    expect(screen.getByRole('alert').textContent).toContain('저장하지 않았습니다');
  });

  it('saves an id, trimmed, and an empty field as no link', () => {
    expect(leaveWith(' C0TESTCHAN ').onSave).toHaveBeenCalledWith('C0TESTCHAN');
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    expect(leaveWith('').onSave).toHaveBeenCalledWith(undefined);
  });

  it('drops the message once the value is right', () => {
    const { onSave, input } = leaveWith('#general');
    fireEvent.change(input, { target: { value: 'C0TESTCHAN' } });
    fireEvent.blur(input);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(onSave).toHaveBeenCalledExactlyOnceWith('C0TESTCHAN');
  });

  it('is the field Settings uses for a project', () => {
    const settings = readFileSync('src/components/SettingsPanel.tsx', 'utf8');
    expect(settings).toContain('<SlackChannelField');
    // The channel list, whose values are ids from Slack, is the only other place that sets it.
    expect(settings.split('slackChannelId: v || undefined')).toHaveLength(2);
  });
});
