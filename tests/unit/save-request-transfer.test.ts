import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type { SaveRequest } from '../../src/ports';
import {
  parseSaveRequest,
  requestHash,
} from '../../src/platform/desktop/main/persistence/save-data';

const request: SaveRequest = {
  operationId: 'operation',
  documentId: 'document',
  format: 'markdown',
  target: { ref: { storageId: 'local', resourceId: 'target' }, expectedRevision: null },
  snapshot: { text: '![x](a.png)', fileMetadata: { encoding: 'utf-8', bom: false } },
  access: null,
};

it('сохраняет прежний хеш запроса без источника и проверяет новый источник', () => {
  const legacy = createHash('sha256')
    .update(
      JSON.stringify([
        'operation',
        'document',
        'markdown',
        'local',
        'target',
        null,
        '![x](a.png)',
        'utf-8',
        false,
        null,
      ]),
    )
    .digest('hex');
  expect(parseSaveRequest(request)).toEqual({ ok: true, value: request });
  expect(requestHash(request)).toBe(legacy);
  const withSource = { ...request, source: { storageId: 'local', resourceId: 'source' } };
  expect(parseSaveRequest(withSource)).toEqual({ ok: true, value: withSource });
  expect(requestHash(withSource)).not.toBe(legacy);
  expect(requestHash(withSource)).not.toBe(
    requestHash({ ...withSource, source: { storageId: 'local', resourceId: 'other' } }),
  );
});

it('отклоняет чужой, совпадающий, лишний и некорректный источник', () => {
  for (const candidate of [
    { ...request, source: undefined },
    { ...request, source: null },
    { ...request, source: { storageId: 'other', resourceId: 'source' } },
    { ...request, source: { storageId: 'local', resourceId: 'target' } },
    { ...request, source: { storageId: 'local', resourceId: 'source', path: '/tmp/a' } },
    { ...request, format: 'txt', source: { storageId: 'local', resourceId: 'source' } },
  ]) {
    expect(parseSaveRequest(candidate).ok).toBe(false);
  }
});
