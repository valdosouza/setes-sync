import { fetchEmitterRegime, parseCrt, crtGroup } from '@modules/sync/emitter-regime'

/**
 * TRIB.E2.P1 — leitura do regime do emitente (conexão mockada, sem banco).
 */
const connWith = (rows: unknown[]) => ({
  query: jest.fn(async () => [rows]),
}) as any

describe('fetchEmitterRegime', () => {
  it.each([
    ['1', 'simples'],
    ['2', 'simples'],
    ['3', 'normal'],
  ])('CRT %s dá %s', async (crt, group) => {
    expect(await fetchEmitterRegime(connWith([{ taxRegime: crt }]), 7)).toBe(group)
  })

  it('aceita o CRT com texto depois do primeiro dígito (como o parseCrt do setes-api)', async () => {
    expect(await fetchEmitterRegime(connWith([{ taxRegime: ' 3 - Regime Normal' }]), 7)).toBe('normal')
  })

  it('linha ausente dá null', async () => {
    expect(await fetchEmitterRegime(connWith([]), 7)).toBeNull()
  })

  it.each([[null], [''], ['9'], ['X'], ['0']])('CRT inválido %p dá null', async crt => {
    expect(await fetchEmitterRegime(connWith([{ taxRegime: crt }]), 7)).toBeNull()
  })

  it('a entidade do emitente tem o id da instituição (suposição 1) e só a linha viva', async () => {
    const conn = connWith([{ taxRegime: '1' }])
    await fetchEmitterRegime(conn, 7)
    const [sql, params] = conn.query.mock.calls[0]
    expect(sql).toMatch(/FROM tb_entity_tax/)
    expect(sql).toMatch(/deleted = 'N'/)
    expect(params).toEqual([7, 7])
  })
})

describe('parseCrt e crtGroup', () => {
  it('espelham o setes-api', () => {
    expect(parseCrt(undefined)).toBeNull()
    expect(parseCrt('2')).toBe('2')
    expect(crtGroup('1')).toBe('simples')
    expect(crtGroup('3')).toBe('normal')
    expect(crtGroup(null)).toBeNull()
    expect(crtGroup('4')).toBeNull()
  })
})
