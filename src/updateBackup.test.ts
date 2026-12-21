import { describe, expect, it, vi } from 'vitest';
import { backupBeforeUpdate, formatUpdateBackupError } from './updateBackup';

describe('backupBeforeUpdate', () => {
  it('runs the pre-update export command and reports success as null', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    await expect(backupBeforeUpdate(invoke)).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledWith('db_export_before_update');
  });

  it('returns the error text when the export fails or times out', async () => {
    const invoke = vi.fn().mockRejectedValue('export did not finish within 60s');
    await expect(backupBeforeUpdate(invoke)).resolves.toBe('export did not finish within 60s');
    await expect(backupBeforeUpdate(vi.fn().mockRejectedValue(new Error('disk full')))).resolves.toBe('disk full');
    await expect(backupBeforeUpdate(vi.fn().mockRejectedValue(''))).resolves.toBe('unknown error');
  });
});

describe('formatUpdateBackupError', () => {
  it('says the update was not installed and includes the reason, in ko and en', () => {
    const ko = formatUpdateBackupError('disk full', 'ko');
    expect(ko.title).toBe('업데이트를 멈췄습니다');
    expect(ko.message).toContain('설치하지 않았습니다');
    expect(ko.message).toContain('원인: disk full');
    const en = formatUpdateBackupError('disk full', 'en');
    expect(en.title).toBe('Update stopped');
    expect(en.message).toContain('was not installed');
    expect(en.message).toContain('Reason: disk full');
  });
});
