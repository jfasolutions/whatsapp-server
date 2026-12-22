import { beforeEach, describe, expect, it, vi } from 'vitest';

const model = { upsert: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), delete: vi.fn() };
vi.mock('./shared.js', () => ({
  usePrisma: () => ({ session: model }),
  useLogger: () => ({ info: vi.fn(), error: vi.fn() }),
}));

import { useSession } from './session.js';

beforeEach(() => {
  vi.resetAllMocks();
  model.findUniqueOrThrow.mockRejectedValue({ code: 'P2025' });
  model.findMany.mockResolvedValue([]);
});

describe('chaves da sessão', () => {
  it('message-secret não vai para o banco; as outras chaves do mesmo lote vão', async () => {
    const { state } = await useSession('s1');
    await state.keys.set({ 'message-secret': { a: { secret: Buffer.alloc(32) }, b: null }, 'lid-mapping': { '55': '99' } });

    expect(model.upsert).toHaveBeenCalledTimes(1);
    expect(model.upsert.mock.calls[0][0].create).toMatchObject({ id: 'lid-mapping-55', sessionId: 's1', data: '"99"' });
    expect(model.delete).not.toHaveBeenCalled();
  });

  it('ler message-secret não consulta o banco', async () => {
    const { state } = await useSession('s1');
    expect(await state.keys.get('message-secret', ['a'])).toEqual({});
    expect(model.findMany).not.toHaveBeenCalled();
  });
});
