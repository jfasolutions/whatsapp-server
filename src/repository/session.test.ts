import { beforeEach, describe, expect, it, vi } from 'vitest';

const model = { upsert: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), deleteMany: vi.fn() };
const logger = { info: vi.fn(), error: vi.fn() };
vi.mock('./shared.js', () => ({
  usePrisma: () => ({ session: model }),
  useLogger: () => logger,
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
    expect(model.deleteMany).not.toHaveBeenCalled();
  });

  it('ler message-secret não consulta o banco', async () => {
    const { state } = await useSession('s1');
    expect(await state.keys.get('message-secret', ['a'])).toEqual({});
    expect(model.findMany).not.toHaveBeenCalled();
  });

  it('apagar chave que não existe não é erro', async () => {
    model.deleteMany.mockResolvedValue({ count: 0 });
    const { state } = await useSession('s1');
    await state.keys.set({ session: { '55:1.0': null } });

    expect(model.deleteMany).toHaveBeenCalledWith({ where: { id: 'session-55-1.0', sessionId: 's1' } });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('falha de verdade do banco ao apagar continua no log', async () => {
    model.deleteMany.mockRejectedValue(new Error("Can't reach database server"));
    const { state } = await useSession('s1');
    await state.keys.set({ session: { a: null } });
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
