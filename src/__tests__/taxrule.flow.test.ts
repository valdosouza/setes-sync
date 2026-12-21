/**
 * TRIB.E2.P2 — fluxo do /tax-rule/sincronize, sem banco. O banco simulado
 * guarda as linhas pela chave da migration 086 do setes-api (regra e peças
 * por id + tb_institution_id; PIS/COFINS por id + institution + kind), com
 * snapshot no begin e volta no rollback. Prova: seletor e peças pelo id;
 * reenvio idempotente; peça ausente apagada; 409/422/400; padrão do Simples
 * (CST 07 no logger); regime normal sem a peça; IPI sem CST sem a peça;
 * deleted='S'; duas instituições no mesmo schema sem mistura. TRIB.E3.P1: o
 * elo com o registro da reforma (selector.taxesIbscbsId) e a exclusão sem a
 * peça tb_tax_rule_ibscbs.
 */

type Call = { conn: number; kind: string; sql?: string; params?: unknown[] }
type Row = { table: string; id: unknown; inst: unknown; kind?: unknown; params: unknown[]; deleted: 'S' | 'N' }

const mockCalls: Call[] = []
const mockStore = new Map<string, Row>()
const mockState = {
  connSeq: 0,
  cfopExists: true, cfopWay: 'S' as string | null,
  stateExists: true, productSynced: true, observationSynced: true,
  crt: '1' as string | null,
  missing: new Set<string>(),            // 'tabela:código' fora do catálogo central
  taxes: new Map<string, 'S' | 'N'>(),   // registro da reforma 'id|inst' → deleted
}

function mockConn() {
  const id = ++mockState.connSeq
  let snapshot: Map<string, Row> | null = null
  const push = (kind: string, sql?: string, params?: unknown[]) => mockCalls.push({ conn: id, kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      push('query', sql, params)
      let m: RegExpMatchArray | null
      if (/FROM setes_central\.tb_cfop/.test(sql)) {
        return [mockState.cfopExists ? [{ id: params[0], way: mockState.cfopWay }] : []]
      }
      if (/FROM setes_central\.tb_state/.test(sql)) return [mockState.stateExists ? [{ id: params[0] }] : []]
      if ((m = sql.match(/FROM setes_central\.`(\w+)`/))) {
        return [mockState.missing.has(`${m[1]}:${params[0]}`) ? [] : [{ id: params[0] }]]
      }
      if (/FROM tb_product/.test(sql)) return [mockState.productSynced ? [{ id: params[0] }] : []]
      if (/FROM tb_observation/.test(sql)) return [mockState.observationSynced ? [{ id: params[0] }] : []]
      if (/FROM tb_taxes_ibscbs/.test(sql)) {
        const d = mockState.taxes.get(`${params[0]}|${params[1]}`)
        return [d ? [{ deleted: d }] : []]
      }
      if (/FROM tb_entity_tax/.test(sql)) return [mockState.crt === null ? [] : [{ taxRegime: mockState.crt }]]
      if ((m = sql.match(/INSERT INTO (tb_tax_rule\w*)/))) {
        const table = m[1]
        const kind = table === 'tb_tax_rule_pis_cofins' ? params[2] : undefined
        mockStore.set([table, params[0], params[1], kind ?? ''].join('|'),
          { table, id: params[0], inst: params[1], kind, params, deleted: 'N' })
        return [{ affectedRows: 1 }]
      }
      if ((m = sql.match(/UPDATE (tb_tax_rule\w*) SET deleted = 'S'.*WHERE id = \? AND tb_institution_id = \?/s))) {
        let n = 0
        for (const r of mockStore.values()) {
          if (r.table === m[1] && r.id === params[0] && r.inst === params[1]) { r.deleted = 'S'; n++ }
        }
        return [{ affectedRows: n }]
      }
      return [[]]
    }),
    beginTransaction: jest.fn(async () => {
      snapshot = new Map([...mockStore].map(([k, r]) => [k, { ...r }]))
      push('begin')
    }),
    commit:   jest.fn(async () => { snapshot = null; push('commit') }),
    rollback: jest.fn(async () => {
      if (snapshot) { mockStore.clear(); for (const [k, r] of snapshot) mockStore.set(k, r) }
      push('rollback')
    }),
    release: jest.fn(() => push('release')),
  }
}

jest.mock('@shared/db/connection', () => ({
  __esModule: true,
  default: {
    getConnection: jest.fn(async () => mockConn()),
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (/tb_sync_api_key/.test(sql)) {
        const inst = Number(String(params[0]).match(/-i(\d+)$/)?.[1] ?? 7)
        return [[{ tb_institution_id: inst, establishment_code: '001', active: 'S', schema_name: 'setes_teste' }]]
      }
      return [[]]
    }),
  },
}))

jest.mock('@shared/logger/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import request from 'supertest'
import app from '../app'
import logger from '@shared/logger/logger'

let keySeq = 0
const post = (payload: object, inst = 7) =>
  request(app).post('/tax-rule/sincronize').set('X-Api-Key', `k-tr-${++keySeq}-i${inst}`).send(payload)

const full = (over: Record<string, unknown> = {}) => ({
  id: 6042,
  selector: {
    productId: 228, ncm: '22021000', origin: '0', finalConsumer: 'S', simples: 'N', st: 'N',
    purpose: '0', direction: 'S', cfopId: '5102', stateId: 41, observationId: 1,
  },
  icms: { csosn: '102', modBc: '3', aliq: 0, dischargeId: 9 },
  icmsSt: { modBcSt: '4', propagateBaseReduction: 'N' },
  ipi: { cst: '53', aliq: 0 },
  pisCofins: [{ kind: 'P', cst: '01', aliq: 0.65 }, { kind: 'C', cst: '01', aliq: 3 }],
  ii: { iiAliq: 10 },
  deleted: 'N',
  ...over,
})
const icmsOnly = (over: Record<string, unknown> = {}) =>
  full({ icmsSt: undefined, ipi: undefined, pisCofins: undefined, ii: undefined, ...over })
const sel = (over: Record<string, unknown>) => ({ ...full().selector, ...over })

const rows = (table: string, inst = 7, deleted: 'S' | 'N' = 'N') =>
  [...mockStore.values()].filter(r => r.table === table && r.inst === inst && r.deleted === deleted)
const writes = () => mockCalls.filter(c => /^\s*(INSERT|UPDATE)/.test(c.sql ?? ''))
const warn = logger.warn as jest.Mock
const info = logger.info as jest.Mock

beforeEach(() => {
  mockCalls.length = 0
  mockStore.clear()
  Object.assign(mockState, {
    connSeq: 0, cfopExists: true, cfopWay: 'S', stateExists: true, productSynced: true,
    observationSynced: true, crt: '1', missing: new Set<string>(), taxes: new Map<string, 'S' | 'N'>(),
  })
  jest.clearAllMocks()
})

describe('/tax-rule/sincronize — grava pelo id local (T1)', () => {
  it('grava o seletor e as 5 peças pela chave (id, instituição) e responde {ok, id}', async () => {
    const res = await post(full())
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 6042 })
    expect(mockCalls.some(c => c.sql === 'USE `setes_teste`')).toBe(true)

    const [rule] = rows('tb_tax_rule')
    expect(rule.params).toEqual([6042, 7, 228, '22021000', '0', 'S', 'N', 'N', '0', 'S', '5102', 41, 1])
    expect(rows('tb_tax_rule_icms')[0].params).toEqual([6042, 7, null, '102', '3', 9, 0, null, null, 'N', null, 'N'])
    expect(rows('tb_tax_rule_icms_st')[0].params).toEqual([6042, 7, '4', 'N'])
    expect(rows('tb_tax_rule_ipi')[0].params).toEqual([6042, 7, '53', 0])
    expect(rows('tb_tax_rule_pis_cofins').map(r => r.params)).toEqual([[6042, 7, 'P', '01', 0.65], [6042, 7, 'C', '01', 3]])
    expect(rows('tb_tax_rule_ii')[0].params).toEqual([6042, 7, 10, null, null, null, null])
    // a peça de IBS/CBS fica fora do contrato: o upsert não a toca
    expect(mockCalls.some(c => /tb_tax_rule_ibscbs/.test(c.sql ?? ''))).toBe(false)
  })

  it('toda escrita na regra e nas peças leva tb_institution_id', async () => {
    await post(full())
    for (const w of writes()) {
      expect(w.sql).toMatch(/tb_institution_id/)
      expect(w.params?.slice(0, 2)).toEqual([6042, 7])
    }
  })

  it('reenvio é idempotente: as mesmas escritas e as mesmas linhas', async () => {
    await post(full())
    const first = writes().map(w => [w.sql, w.params])
    const before = JSON.stringify([...mockStore.entries()])
    mockCalls.length = 0
    await post(full())
    expect(writes().map(w => [w.sql, w.params])).toEqual(first)
    expect(JSON.stringify([...mockStore.entries()])).toBe(before)
    expect(rows('tb_tax_rule')).toHaveLength(1)
    expect(rows('tb_tax_rule_pis_cofins')).toHaveLength(2)
  })

  it('peça ausente no reenvio é apagada (soft delete); a presente fica', async () => {
    mockState.crt = '3'          // regime normal: o padrão não completa o C que falta (no Simples ele voltaria com 07)
    await post(full())
    const res = await post(full({ icmsSt: null, ipi: undefined, ii: undefined, pisCofins: [{ kind: 'P', cst: '01', aliq: 0.65 }] }))
    expect(res.status).toBe(200)
    expect(rows('tb_tax_rule_icms')).toHaveLength(1)
    for (const t of ['tb_tax_rule_icms_st', 'tb_tax_rule_ipi', 'tb_tax_rule_ii']) {
      expect(rows(t)).toHaveLength(0)
      expect(rows(t, 7, 'S')).toHaveLength(1)
    }
    expect(rows('tb_tax_rule_pis_cofins').map(r => r.kind)).toEqual(['P'])
    expect(rows('tb_tax_rule_pis_cofins', 7, 'S').map(r => r.kind)).toEqual(['C'])
  })

  it('produto 0, UF 0 e observação 0 viram NULL e não são consultados; UF nula também', async () => {
    const res = await post(full({ selector: sel({ productId: 0, stateId: 0, observationId: 0 }) }))
    expect(res.status).toBe(200)
    const p = rows('tb_tax_rule')[0].params
    expect([p[2], p[11], p[12]]).toEqual([null, null, null])
    expect(mockCalls.some(c => /FROM (tb_product|tb_observation|setes_central\.tb_state)/.test(c.sql ?? ''))).toBe(false)

    const res2 = await post(full({ id: 6043, selector: sel({ stateId: null }) }))
    expect(res2.status).toBe(200)
    expect(rows('tb_tax_rule').find(r => r.id === 6043)!.params[11]).toBeNull()
  })

  it('CHAR do Firebird com espaço e CFOP numérico são aceitos como texto trimado', async () => {
    const res = await post(icmsOnly({
      selector: sel({ finalConsumer: 'S ', simples: 'N ', st: 'N ', direction: 'S ', origin: 0, purpose: 0, cfopId: 5102 }),
      icms: { csosn: '102 ', deferred: ' ', highlight: '' },
    }))
    expect(res.status).toBe(200)
    expect(rows('tb_tax_rule')[0].params.slice(4, 11)).toEqual(['0', 'S', 'N', 'N', '0', 'S', '5102'])
    expect(rows('tb_tax_rule_icms')[0].params.slice(3, 4)).toEqual(['102'])
  })
})

describe('/tax-rule/sincronize — padrão de preenchimento (desenho §4)', () => {
  it('Simples sem PIS/COFINS: grava P e C com CST 07 sem alíquota e registra no logger', async () => {
    mockState.crt = '1'
    const res = await post(icmsOnly())
    expect(res.status).toBe(200)
    expect(rows('tb_tax_rule_pis_cofins').map(r => r.params)).toEqual([[6042, 7, 'P', '07', null], [6042, 7, 'C', '07', null]])
    const call = info.mock.calls.find(c => /padrão de preenchimento/.test(c[0]))
    expect(call?.[1]).toEqual({ taxRuleId: 6042, regime: 'simples', defaultsApplied: ['pisCofins.P', 'pisCofins.C'] })
    // o 07 completado também é conferido no catálogo central
    expect(mockCalls.filter(c => /setes_central\.`tb_tax_(pis|cofins)`/.test(c.sql ?? '')).map(c => c.params)).toEqual([['07'], ['07']])
  })

  it('Simples com PIS/COFINS da origem: não sobrescreve e não registra padrão', async () => {
    await post(full())
    expect(rows('tb_tax_rule_pis_cofins').map(r => r.params[3])).toEqual(['01', '01'])
    expect(info.mock.calls.some(c => /padrão de preenchimento/.test(c[0]))).toBe(false)
  })

  it.each([['3', 'normal'], [null, 'desconhecido']])(
    'regime %s: grava sem a peça PIS/COFINS e registra a pendência', async (crt, label) => {
      mockState.crt = crt
      const res = await post(icmsOnly())
      expect(res.status).toBe(200)
      expect(rows('tb_tax_rule')).toHaveLength(1)
      expect(rows('tb_tax_rule_pis_cofins')).toHaveLength(0)
      expect(info.mock.calls.some(c => /padrão de preenchimento/.test(c[0]))).toBe(false)
      const call = warn.mock.calls.find(c => /pendente de faturamento/.test(c[0]))
      expect(call?.[0]).toMatch(new RegExp(`regime ${label}`))
      expect(call?.[1]).toMatchObject({ taxRuleId: 6042, missingKinds: ['P', 'C'] })
    })
})

describe('/tax-rule/sincronize — IPI sem CST (decisão do Valdo, opção 1)', () => {
  it.each([[{ aliq: 5 }, 5], [{ cst: '', aliq: 5 }, 5], [{}, null]])(
    'ipi %j: grava a regra sem a peça IPI, registra no logger e responde 200', async (ipi, ignored) => {
      const res = await post(full({ ipi }))
      expect(res.status).toBe(200)
      expect(rows('tb_tax_rule')).toHaveLength(1)
      expect(rows('tb_tax_rule_ipi')).toHaveLength(0)
      expect(mockCalls.some(c => /INSERT INTO tb_tax_rule_ipi/.test(c.sql ?? ''))).toBe(false)
      const call = warn.mock.calls.find(c => /IPI sem CST/.test(c[0]))
      expect(call?.[1]).toEqual({ taxRuleId: 6042, ignoredIpiAliq: ignored })
    })
})

describe('/tax-rule/sincronize — recusas (T2)', () => {
  const refused = (status: number) => {
    expect(mockStore.size).toBe(0)
    expect(mockCalls.some(c => c.kind === 'rollback')).toBe(true)
    expect(mockCalls.some(c => c.kind === 'commit')).toBe(false)
    expect(status).not.toBe(200)
  }

  it.each([
    ['productSynced', 'PRODUCT_NOT_SYNCED', 'selector.productId'],
    ['observationSynced', 'OBSERVATION_NOT_SYNCED', 'selector.observationId'],
    ['cfopExists', 'CFOP_NOT_FOUND', 'selector.cfopId'],
    ['stateExists', 'STATE_NOT_FOUND', 'selector.stateId'],
  ] as const)('%s = false: 409 %s sem gravar nada', async (flag, code, field) => {
    mockState[flag] = false
    const res = await post(full())
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ ok: false, code })
    expect(res.body.fields[0].field).toBe(field)
    refused(res.status)
  })

  it.each([
    ['tb_tax_icms_sn:102', 'icms.csosn'],
    ['tb_deter_base_tax_icms:3', 'icms.modBc'],
    ['tb_discharge_icms:9', 'icms.dischargeId'],
    ['tb_deter_base_tax_icms_st:4', 'icmsSt.modBcSt'],
    ['tb_tax_ipi:53', 'ipi.cst'],
    ['tb_tax_pis:01', 'pisCofins.P.cst'],
    ['tb_tax_cofins:01', 'pisCofins.C.cst'],
  ])('código fora do catálogo central (%s): 422 no campo %s', async (miss, field) => {
    mockState.missing.add(miss)
    const res = await post(full())
    expect(res.status).toBe(422)
    expect(res.body.fields.map((f: any) => f.field)).toEqual([field])
    refused(res.status)
  })

  it('CST de ICMS do regime normal fora do catálogo: 422 em icms.cstNr', async () => {
    mockState.missing.add('tb_tax_icms_nr:00')
    const res = await post(icmsOnly({ icms: { cstNr: '00' } }))
    expect(res.status).toBe(422)
    expect(res.body.fields.map((f: any) => f.field)).toEqual(['icms.cstNr'])
  })

  it('CFOP de sentido contrário ao da regra: 422', async () => {
    mockState.cfopWay = 'E'
    const res = await post(full())
    expect(res.status).toBe(422)
    expect(res.body.fields).toEqual([{ field: 'selector.cfopId', message: expect.stringMatching(/entrada — contradiz/) }])
    refused(res.status)
  })

  it('CFOP sem sentido (way) no catálogo: 422', async () => {
    mockState.cfopWay = null
    const res = await post(full())
    expect(res.status).toBe(422)
    expect(res.body.fields[0].message).toMatch(/sem sentido/)
  })

  it.each([
    ['nenhuma peça', { icms: undefined, icmsSt: undefined, ipi: undefined, pisCofins: undefined, ii: undefined }],
    ['lista de PIS/COFINS vazia', { icms: undefined, icmsSt: undefined, ipi: undefined, pisCofins: [], ii: undefined }],
    ['só ICMS-ST', { icms: undefined, ipi: undefined, pisCofins: undefined, ii: undefined }],
    ['só IPI sem CST', { icms: undefined, icmsSt: undefined, ipi: { aliq: 5 }, pisCofins: undefined, ii: undefined }],
  ])('regra sem peça (%s): 400', async (_label, over) => {
    const res = await post(full(over))
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('TAX_RULE_WITHOUT_PIECE')
    refused(res.status)
  })

  it('ICMS-ST sem ICMS (com outra peça): 422', async () => {
    const res = await post(full({ icms: undefined }))
    expect(res.status).toBe(422)
    expect(res.body.fields[0].field).toBe('icmsSt')
  })

  it.each([
    ['sem direction', { selector: sel({ direction: undefined }) }],
    ['NCM com 7 dígitos', { selector: sel({ ncm: '2202100' }) }],
    ['flag em branco', { selector: sel({ simples: ' ' }) }],
    ['origem fora do domínio', { selector: sel({ origin: '9' }) }],
    ['id 0', { id: 0 }],
    ['ICMS sem CST nem CSOSN', { icms: { modBc: '3' } }],
    ['dois PIS', { pisCofins: [{ kind: 'P', cst: '01' }, { kind: 'P', cst: '07' }] }],
    ['CST de PIS com 3 caracteres', { pisCofins: [{ kind: 'P', cst: '001' }] }],
  ])('corpo inválido (%s): 400', async (_label, over) => {
    const res = await post(full(over))
    expect(res.status).toBe(400)
    expect(res.body.ok).toBe(false)
    expect(mockStore.size).toBe(0)
  })
})

describe('/tax-rule/sincronize — exclusão e instituições (T3)', () => {
  it("deleted='S' apaga a regra e as 5 peças pelo par, sem conferir referências nem tocar tb_tax_rule_ibscbs", async () => {
    await post(full())
    mockCalls.length = 0
    mockState.productSynced = false                       // a exclusão nunca fica presa num 409
    const res = await post(full({ deleted: 'S' }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 6042 })
    for (const t of ['tb_tax_rule', 'tb_tax_rule_icms', 'tb_tax_rule_icms_st', 'tb_tax_rule_ipi', 'tb_tax_rule_ii']) {
      expect(rows(t)).toHaveLength(0)
      expect(rows(t, 7, 'S')).toHaveLength(1)
    }
    expect(rows('tb_tax_rule_pis_cofins', 7, 'S')).toHaveLength(2)
    const deletes = writes()
    expect(deletes.map(w => w.sql!.match(/UPDATE (\w+)/)![1])).toEqual(['tb_tax_rule', 'tb_tax_rule_icms',
      'tb_tax_rule_icms_st', 'tb_tax_rule_ipi', 'tb_tax_rule_pis_cofins', 'tb_tax_rule_ii'])
    expect(mockCalls.some(c => /tb_tax_rule_ibscbs/.test(c.sql ?? ''))).toBe(false)
    expect(deletes.every(w => /SET deleted = 'S'/.test(w.sql!) && JSON.stringify(w.params) === '[6042,7]')).toBe(true)
    expect(mockCalls.some(c => /INSERT|FROM tb_product|setes_central/.test(c.sql ?? ''))).toBe(false)
  })

  it("deleted='S' de regra que não existe: 200, nada gravado, registro no logger", async () => {
    const res = await post(full({ deleted: 'S' }))
    expect(res.status).toBe(200)
    expect(mockStore.size).toBe(0)
    expect(info.mock.calls.some(c => /não existe na web/.test(c[0]))).toBe(true)
  })

  it('o mesmo id em duas instituições grava duas regras; apagar numa não toca a outra', async () => {
    expect((await post(full(), 7)).status).toBe(200)
    expect((await post(full({ ii: undefined }), 8)).status).toBe(200)
    for (const inst of [7, 8]) {
      expect(rows('tb_tax_rule', inst)).toHaveLength(1)
      expect(rows('tb_tax_rule_pis_cofins', inst)).toHaveLength(2)
    }
    expect(rows('tb_tax_rule_ii', 7)).toHaveLength(1)    // o reenvio da 8 sem II não apagou o II da 7
    expect(rows('tb_tax_rule_ii', 8)).toHaveLength(0)

    expect((await post(full({ deleted: 'S' }), 7)).status).toBe(200)
    expect(rows('tb_tax_rule', 7)).toHaveLength(0)
    expect(rows('tb_tax_rule', 8)).toHaveLength(1)
    expect(rows('tb_tax_rule_icms', 8)).toHaveLength(1)
  })

  it('produto e observação são procurados pelo par (id, instituição)', async () => {
    await post(full(), 8)
    const p = mockCalls.find(c => /FROM tb_product/.test(c.sql ?? ''))!
    const o = mockCalls.find(c => /FROM tb_observation/.test(c.sql ?? ''))!
    expect(p.sql).toMatch(/tb_institution_id = \?/)
    expect(p.params).toEqual([228, 8])
    expect(o.sql).toMatch(/tb_institution_id = \?/)
    expect(o.params).toEqual([1, 8])
  })
})

describe('/tax-rule/sincronize — elo com o registro da reforma (TRIB.E3.P1)', () => {
  const ruleInsert = () => mockCalls.find(c => /INSERT INTO tb_tax_rule\s/.test(c.sql ?? ''))!
  const linkOf = () => {
    const c = ruleInsert()
    return /tb_taxes_ibscbs_id/.test(c.sql!) ? c.params![13] : undefined
  }
  const taxesLookup = () => mockCalls.find(c => /FROM tb_taxes_ibscbs/.test(c.sql ?? ''))

  it('com o elo para registro vivo, a regra aponta para ele (lido com LOCK IN SHARE MODE)', async () => {
    mockState.taxes.set('3|7', 'N')
    const res = await post(full({ selector: sel({ taxesIbscbsId: 3 }) }))
    expect(res.status).toBe(200)
    expect(linkOf()).toBe(3)
    const l = taxesLookup()!
    expect(l.sql).toMatch(/LOCK IN SHARE MODE/)
    expect(l.params).toEqual([3, 7])
    expect(ruleInsert().sql).toMatch(/tb_taxes_ibscbs_id = VALUES\(tb_taxes_ibscbs_id\)/)
    expect(warn.mock.calls.some(c => /registro da reforma/.test(c[0]))).toBe(false)
  })

  it.each([['nulo', null], ['zero', 0]])('com o elo %s, a regra fica sem registro', async (_n, v) => {
    const res = await post(full({ selector: sel({ taxesIbscbsId: v }) }))
    expect(res.status).toBe(200)
    expect(linkOf()).toBeNull()
    expect(ruleInsert().sql).toMatch(/tb_taxes_ibscbs_id = VALUES/)
    expect(taxesLookup()).toBeUndefined()
  })

  it('sem a chave, o SQL não cita a coluna (o elo gravado não muda; regra nova nasce sem registro)', async () => {
    const res = await post(full())
    expect(res.status).toBe(200)
    expect(ruleInsert().sql).not.toMatch(/tb_taxes_ibscbs_id/)
    expect(ruleInsert().params).toHaveLength(13)
    expect(taxesLookup()).toBeUndefined()
  })

  it('elo para registro excluído grava sem registro e avisa no log (SETES-SYNC#13)', async () => {
    mockState.taxes.set('3|7', 'S')
    const res = await post(full({ selector: sel({ taxesIbscbsId: 3 }) }))
    expect(res.status).toBe(200)
    expect(linkOf()).toBeNull()
    expect(warn.mock.calls.some(c => /registro da reforma 3 excluído na web/.test(c[0]))).toBe(true)
  })

  it('elo para registro inexistente grava sem registro e avisa no log (SETES-SYNC#19)', async () => {
    const res = await post(full({ selector: sel({ taxesIbscbsId: 3 }) }))
    expect(res.status).toBe(200)
    expect(rows('tb_tax_rule')).toHaveLength(1)
    expect(linkOf()).toBeNull()
    expect(warn.mock.calls.some(c => /registro da reforma 3 não está na web/.test(c[0]))).toBe(true)
  })

  it('registro de outra instituição conta como inexistente', async () => {
    mockState.taxes.set('3|8', 'N')
    const res = await post(full({ selector: sel({ taxesIbscbsId: 3 }) }), 7)
    expect(res.status).toBe(200)
    expect(linkOf()).toBeNull()
    expect(taxesLookup()!.params).toEqual([3, 7])
  })

  it('elo com id inválido = 400 sem gravar', async () => {
    const res = await post(full({ selector: sel({ taxesIbscbsId: -1 }) }))
    expect(res.status).toBe(400)
    expect(mockStore.size).toBe(0)
  })

  it('registro conferido depois de produto e observação: 409 de produto não lê o registro', async () => {
    mockState.productSynced = false
    const res = await post(full({ selector: sel({ taxesIbscbsId: 3 }) }))
    expect(res.status).toBe(409)
    expect(taxesLookup()).toBeUndefined()
  })
})
