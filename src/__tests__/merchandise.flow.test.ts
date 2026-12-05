/**
 * D-SY10 — fluxo do /merchandise/sincronize: categoria conferida ANTES do catálogo
 * (o 409 CATEGORY_NOT_SYNCED não cria item central), cada catálogo na sua conexão e
 * transação sob a trava nomeada, e só DEPOIS a conexão da transação do produto —
 * a requisição nunca segura duas conexões do pool ao mesmo tempo. Sem banco.
 */

type Ev = { conn: number; kind: string; sql?: string; params?: unknown[] }
const mockEvents: Ev[] = []
// storedKind: o tb_product.kind já gravado (null = produto novo), visto pela
// leitura cedo e dentro da transação; storedKindInTx (quando definido) troca o
// que a transação vê — o produto gravado entre as duas leituras.
const mockState = {
  categorySynced: true, catalogExists: false, connSeq: 0, open: 0, maxOpen: 0,
  storedKind: null as string | null, storedKindInTx: undefined as string | null | undefined,
  // PROD.E8.P1: o nível 1 já gravado (null = não há) e o GTIN já com outro nível vivo (null = livre)
  tradeUnit: null as Record<string, unknown> | null,
  gtinTakenBy: null as Record<string, unknown> | null,
}
const kindInTx = () => (mockState.storedKindInTx !== undefined ? mockState.storedKindInTx : mockState.storedKind)

function mockConn() {
  const id = ++mockState.connSeq
  mockState.open++
  mockState.maxOpen = Math.max(mockState.maxOpen, mockState.open)
  const push = (kind: string, sql?: string, params?: unknown[]) => mockEvents.push({ conn: id, kind, sql, params })
  return {
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      push('query', sql, params)
      if (/GET_LOCK/.test(sql)) return [[{ ok: 1 }]]
      if (/SELECT id, deleted FROM setes_central/.test(sql)) return [[]]
      if (/MAX\(id\)/.test(sql)) return [[{ nextId: 10 + id }]]
      if (/FROM `[^`]+`\.tb_category/.test(sql)) return [mockState.categorySynced ? [{ id: 12 }] : []]
      if (/FROM tb_product WHERE id/.test(sql)) { const k = kindInTx(); return [k ? [{ id: 501, kind: k }] : []] }
      if (/FROM tb_merchandise_trade_unit[\s\S]*live_gtin/.test(sql)) return [mockState.gtinTakenBy ? [mockState.gtinTakenBy] : []]
      if (/FROM tb_merchandise_trade_unit[\s\S]*level = 1/.test(sql)) return [mockState.tradeUnit ? [mockState.tradeUnit] : []]
      return [[]]
    }),
    beginTransaction: jest.fn(async () => push('begin')),
    commit:           jest.fn(async () => push('commit')),
    rollback:         jest.fn(async () => push('rollback')),
    release:          jest.fn(() => { mockState.open--; push('release') }),
    destroy:          jest.fn(() => { mockState.open--; push('destroy') }),
  }
}

jest.mock('@shared/db/connection', () => ({
  __esModule: true,
  default: {
    getConnection: jest.fn(async () => mockConn()),
    query: jest.fn(async (sql: string, params?: unknown[]) => {
      mockEvents.push({ conn: 0, kind: 'pool', sql, params })
      if (/tb_sync_api_key/.test(sql)) {
        return [[{ tb_institution_id: 7, establishment_code: '001', active: 'S', schema_name: 'setes_teste' }]]
      }
      if (/tb_category/.test(sql)) return [mockState.categorySynced ? [{ id: 12 }] : []]
      if (/SELECT id FROM setes_central/.test(sql)) return [mockState.catalogExists ? [{ id: 3 }] : []]
      if (/FROM `[^`]+`\.tb_product WHERE id/.test(sql)) return [mockState.storedKind ? [{ kind: mockState.storedKind }] : []]
      return [[]]
    }),
  },
}))

import request from 'supertest'
import app from '../app'

const body = (stock: Record<string, unknown>) => ({
  id: 501,
  product: { description: 'PARAFUSO 6MM', categoryId: 12, kind: 'P' },
  merchandise: { nameBrand: 'ACME' },
  stock: { namePackage: 'CAIXA', ...stock },
})

beforeEach(() => {
  mockEvents.length = 0
  mockState.categorySynced = true
  mockState.catalogExists = false
  mockState.storedKind = null
  mockState.storedKindInTx = undefined
  mockState.tradeUnit = null
  mockState.gtinTakenBy = null
  mockState.connSeq = 0
  mockState.open = 0
  mockState.maxOpen = 0
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

const post = (key: string, payload: object) =>
  request(app).post('/merchandise/sincronize').set('X-Api-Key', key).send(payload)

describe('/merchandise — ordem do catálogo central (D-SY10)', () => {
  it('categoria não sincronizada: 409 sem tocar no catálogo nem abrir transação', async () => {
    mockState.categorySynced = false
    const res = await post('k-flow-1', body({ measureAbbreviation: 'KG', nameMeasure: 'QUILOGRAMA' }))
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('CATEGORY_NOT_SYNCED')
    expect(mockState.connSeq).toBe(0)
    expect(mockEvents.some(e => /GET_LOCK|INSERT INTO setes_central/.test(e.sql ?? ''))).toBe(false)
  })

  it('marca → embalagem → medida, cada uma com a sua trava; depois a transação do produto; nunca 2 conexões', async () => {
    const res = await post('k-flow-2', body({ measureAbbreviation: 'kg', nameMeasure: 'QUILOGRAMA' }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 501 })

    const locks = mockEvents.filter(e => /GET_LOCK/.test(e.sql ?? ''))
    expect(locks.map(e => e.params?.[0])).toEqual(
      ['setes_central.tb_brand', 'setes_central.tb_package', 'setes_central.tb_measure'])
    expect(new Set(locks.map(e => e.conn)).size).toBe(3)      // uma conexão por catálogo

    const measureDedupe = mockEvents.find(e => e.conn === locks[2].conn && /SELECT id, deleted FROM setes_central/.test(e.sql ?? ''))
    expect(measureDedupe?.sql).toMatch(/`abbreviation`/)
    expect(measureDedupe?.params).toEqual(['kg'])

    // a conexão da transação do produto é a 4ª e só nasce depois de os 3 catálogos soltarem a deles
    const mainConn = 4
    const firstMain = mockEvents.findIndex(e => e.conn === mainConn)
    const lastCatalogRelease = mockEvents.map((e, i) => ({ e, i }))
      .filter(x => x.e.conn > 0 && x.e.conn < mainConn && x.e.kind === 'release').pop()!.i
    expect(firstMain).toBeGreaterThan(lastCatalogRelease)
    expect(mockEvents.filter(e => e.conn === mainConn && /INSERT INTO setes_central|GET_LOCK/.test(e.sql ?? ''))).toEqual([])
    expect(mockState.maxOpen).toBe(1)
    expect(mockState.open).toBe(0)
  })

  it('catálogos já existentes (o caso comum): nenhuma trava global — só a conexão do produto', async () => {
    mockState.catalogExists = true
    const res = await post('k-flow-5', body({ measureAbbreviation: 'KG', nameMeasure: 'QUILOGRAMA' }))
    expect(res.status).toBe(200)
    expect(mockEvents.some(e => /GET_LOCK/.test(e.sql ?? ''))).toBe(false)
    expect(mockState.connSeq).toBe(1)
    const links = mockEvents.filter(e => e.kind === 'pool' && /INSERT INTO `setes_teste`\.`tb_institution_has_/.test(e.sql ?? ''))
    expect(links).toHaveLength(3)
  })

  it('executável antigo (só nameMeasure): a medida resolve pela descrição', async () => {
    const res = await post('k-flow-3', body({ nameMeasure: 'UNIDADE' }))
    expect(res.status).toBe(200)
    const lockMeasure = mockEvents.find(e => /GET_LOCK/.test(e.sql ?? '') && e.params?.[0] === 'setes_central.tb_measure')!
    const dedupe = mockEvents.find(e => e.conn === lockMeasure.conn && /SELECT id, deleted FROM setes_central/.test(e.sql ?? ''))
    expect(dedupe?.sql).toMatch(/`description`/)
    expect(dedupe?.params).toEqual(['UNIDADE'])
  })

  it("sem medida nenhuma: dedupe pela ABREVIAÇÃO 'UND'", async () => {
    const res = await post('k-flow-4', body({}))
    expect(res.status).toBe(200)
    const lockMeasure = mockEvents.find(e => /GET_LOCK/.test(e.sql ?? '') && e.params?.[0] === 'setes_central.tb_measure')!
    const dedupe = mockEvents.find(e => e.conn === lockMeasure.conn && /SELECT id, deleted FROM setes_central/.test(e.sql ?? ''))
    expect(dedupe?.sql).toMatch(/`abbreviation`/)
    expect(dedupe?.params).toEqual(['UND'])
  })
})

/**
 * Natureza do produto (D2 revista pela ERP-DESKTOP-SINCRONIZADOR#8, PROD.E6.P1):
 * o /merchandise aceita 'P', 'M' e 'C' (consumo segue o caminho do M e continua
 * 'C' na web) e grava o kind como veio; fora disso, 422 KIND_NOT_ALLOWED antes de
 * qualquer efeito (sem catálogo central, sem conexão de transação).
 */
describe('/merchandise — natureza do produto (P, M e C)', () => {
  const withKind = (product: Record<string, unknown>, merchandise: Record<string, unknown> = { nameBrand: 'ACME' }) => ({
    id: 501,
    product: { description: 'PARAFUSO 6MM', categoryId: 12, ...product },
    merchandise,
    stock: { namePackage: 'CAIXA', measureAbbreviation: 'UND' },
  })
  const PRODUCT_WRITE = { INSERT: /^\s*INSERT INTO tb_product\b/, UPDATE: /^\s*UPDATE tb_product\b/ }
  const productWrite = (verb: 'INSERT' | 'UPDATE') =>
    mockEvents.find(e => e.kind === 'query' && PRODUCT_WRITE[verb].test(e.sql ?? ''))

  it.each(['P', 'M', 'C'])("kind '%s': 200 e o INSERT em tb_product leva o kind como veio", async (kind) => {
    mockState.catalogExists = true
    const res = await post(`k-kind-ins-${kind}`, withKind({ kind }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, id: 501 })
    const insert = productWrite('INSERT')
    expect(insert).toBeDefined()
    expect(insert!.params?.[2]).toBe(kind)
  })

  it("produto gravado como 'P' que chega como 'C': o UPDATE leva 'C' (P, M e C trocam entre si)", async () => {
    mockState.catalogExists = true
    mockState.storedKind = 'P'
    const res = await post('k-kind-upd-C', withKind({ kind: 'C' }))
    expect(res.status).toBe(200)
    expect(productWrite('INSERT')).toBeUndefined()
    const update = productWrite('UPDATE')
    expect(update).toBeDefined()
    expect(update!.params?.[0]).toBe('C')
  })

  it("sem product.kind e com merchandise.kind 'C' (executável antigo): grava 'C'", async () => {
    mockState.catalogExists = true
    const res = await post('k-kind-fallback-C', withKind({}, { nameBrand: 'ACME', kind: 'C' }))
    expect(res.status).toBe(200)
    expect(productWrite('INSERT')!.params?.[2]).toBe('C')
  })

  it.each(['S', 'A', 'c', 'X'])("kind '%s': 422 KIND_NOT_ALLOWED sem catálogo nem transação", async (kind) => {
    const res = await post(`k-kind-refuse-${kind}`, withKind({ kind }))
    expect(res.status).toBe(422)
    expect(res.body.code).toBe('KIND_NOT_ALLOWED')
    expect(mockState.connSeq).toBe(0)
    expect(mockEvents.some(e => /GET_LOCK|INSERT INTO setes_central|tb_institution_has_/.test(e.sql ?? ''))).toBe(false)
  })

  it('o Swagger do /merchandise documenta product.kind como P, M e C', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { swaggerSpec } = require('@shared/swagger/swagger-config')
    const kindProp = swaggerSpec.paths['/merchandise/sincronize'].post
      .requestBody.content['application/json'].schema.properties.product.properties.kind
    expect(kindProp.enum).toEqual(['P', 'M', 'C'])
  })
})

/**
 * A natureza não troca pelo sync (SETES-SYNC#10, PROD.E7.P1): produto já
 * gravado como serviço ('S') que chega pelo /merchandise é recusado com 409
 * PRODUCT_KIND_MISMATCH. A leitura cedo recusa antes do catálogo central; a de
 * dentro da transação é a que vale (produto gravado entre as duas leituras).
 */
describe('/merchandise — serviço gravado não vira mercadoria (SETES-SYNC#10)', () => {
  const asMerchandise = { id: 501, product: { description: 'PARAFUSO 6MM', categoryId: 12, kind: 'P' },
    merchandise: { nameBrand: 'ACME' }, stock: { namePackage: 'CAIXA', measureAbbreviation: 'UND' } }
  const productWrites = () => mockEvents.filter(e => /^\s*(INSERT INTO|UPDATE) tb_product\b/.test(e.sql ?? ''))

  it("gravado como 'S': 409 PRODUCT_KIND_MISMATCH antes do catálogo central e da transação", async () => {
    mockState.storedKind = 'S'
    const res = await post('k-nature-early', asMerchandise)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('PRODUCT_KIND_MISMATCH')
    expect(res.body.error).toMatch(/serviço/)
    expect(mockState.connSeq).toBe(0)
    expect(mockEvents.some(e => /GET_LOCK|INSERT INTO setes_central|tb_institution_has_/.test(e.sql ?? ''))).toBe(false)
    expect(productWrites()).toEqual([])
  })

  it("'S' visto só dentro da transação: 409, rollback e nada gravado em tb_product", async () => {
    mockState.catalogExists = true
    mockState.storedKind = null        // a leitura cedo não vê o produto
    mockState.storedKindInTx = 'S'     // gravado como serviço antes da transação
    const res = await post('k-nature-tx', asMerchandise)
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('PRODUCT_KIND_MISMATCH')
    expect(mockEvents.some(e => e.kind === 'rollback')).toBe(true)
    expect(mockEvents.some(e => e.kind === 'commit')).toBe(false)
    expect(productWrites()).toEqual([])
  })

  it('o Swagger do /merchandise documenta o PRODUCT_KIND_MISMATCH no 409', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { swaggerSpec } = require('@shared/swagger/swagger-config')
    expect(swaggerSpec.paths['/merchandise/sincronize'].post.responses['409'].description)
      .toMatch(/PRODUCT_KIND_MISMATCH/)
  })
})

/**
 * Nível 1 da unidade de venda (SETES-SYNC#11, setes-sync:PROD.E8.P1): o /merchandise grava o nível 1 de
 * tb_merchandise_trade_unit com a medida resolvida, fator 1 e o GTIN só quando o codebar é válido; não toca
 * outros níveis nem as designações de tb_merchandise. Com o catálogo existente o mock resolve a medida no id 3.
 */
describe('/merchandise — nível 1 da unidade de venda (SETES-SYNC#11)', () => {
  const GTIN = '7891234567895'
  const tuSql = () => mockEvents.filter(e => /tb_merchandise_trade_unit/.test(e.sql ?? ''))
  const tuWrites = () => tuSql().filter(e => /^\s*(INSERT|UPDATE)/.test(e.sql ?? ''))
  const commitIdx = () => mockEvents.findIndex(e => e.kind === 'commit')

  beforeEach(() => { mockState.catalogExists = true })

  it('a) produto novo: INSERT do nível 1 com a medida, fator 1, embalagem NULL e o GTIN, antes do commit', async () => {
    const res = await post('k-tu-a', body({ measureAbbreviation: 'UNT', codebar: GTIN }))
    expect(res.status).toBe(200)
    const w = tuWrites()
    expect(w).toHaveLength(1)
    expect(w[0].sql).toMatch(/INSERT INTO tb_merchandise_trade_unit/)
    expect(w[0].sql).toMatch(/VALUES \(\?, \?, 1, \?, NULL, 1, \?, NOW\(\), NOW\(\), \?\)/)
    expect(w[0].params).toEqual([7, 501, 3, GTIN, 'N'])
    expect(mockEvents.indexOf(w[0])).toBeLessThan(commitIdx())
  })

  it.each([
    ['DV errado', '7891234567894'],
    ['prefixo 2 (balança/uso interno)', '2000000000008'],
    ['ausente', undefined],
  ])('b) código %s: o nível 1 nasce sem GTIN', async (_label, codebar) => {
    const res = await post('k-tu-b', body({ measureAbbreviation: 'UNT', ...(codebar ? { codebar } : {}) }))
    expect(res.status).toBe(200)
    const w = tuWrites()
    expect(w).toHaveLength(1)
    expect(w[0].params).toEqual([7, 501, 3, null, 'N'])
  })

  it('c) nível 1 digitado com outra medida: UPDATE só do nível 1, sem outros níveis nem designações', async () => {
    mockState.tradeUnit = { tb_measure_id: 9, factor: '1.000000', gtin: null, deleted: 'N' }
    const res = await post('k-tu-c', body({ measureAbbreviation: 'UNT', codebar: GTIN }))
    expect(res.status).toBe(200)
    const w = tuWrites()
    expect(w).toHaveLength(1)
    expect(w[0].sql).toMatch(/UPDATE tb_merchandise_trade_unit\s+SET tb_measure_id = \?, factor = 1, gtin = \?, deleted = \?/)
    expect(w[0].params).toEqual([3, GTIN, 'N', 7, 501])
    for (const e of tuSql()) expect(e.sql).toMatch(/level = 1/)
    expect(mockEvents.some(e => /taxable_trade_level|default_sale_trade_level/.test(e.sql ?? ''))).toBe(false)
  })

  it('d) nível 1 igual ao que chega: nenhuma escrita (guarda)', async () => {
    mockState.tradeUnit = { tb_measure_id: 3, factor: '1.000000', gtin: GTIN, deleted: 'N' }
    const res = await post('k-tu-d', body({ measureAbbreviation: 'UNT', codebar: GTIN }))
    expect(res.status).toBe(200)
    expect(tuWrites()).toEqual([])
  })

  it('e) GTIN já com outro produto: o nível 1 nasce sem GTIN e o log avisa', async () => {
    mockState.gtinTakenBy = { tb_merchandise_id: 777, level: 1 }
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const res = await post('k-tu-e', body({ measureAbbreviation: 'UNT', codebar: GTIN }))
    expect(res.status).toBe(200)
    const taken = tuSql().find(e => /live_gtin/.test(e.sql ?? ''))
    expect(taken?.params).toEqual([7, '0' + GTIN, 501])
    const w = tuWrites()
    expect(w).toHaveLength(1)
    expect(w[0].params).toEqual([7, 501, 3, null, 'N'])
    expect(warn.mock.calls.some(c => /GTIN já está com outro produto/.test(String(c[0])))).toBe(true)
  })

  it("f) produto excluído: o nível 1 vai com deleted 'S', sem conferir o GTIN ocupado", async () => {
    mockState.tradeUnit = { tb_measure_id: 3, factor: '1.000000', gtin: GTIN, deleted: 'N' }
    const res = await post('k-tu-f', { ...body({ measureAbbreviation: 'UNT', codebar: GTIN }), deleted: 'S' })
    expect(res.status).toBe(200)
    expect(tuSql().some(e => /live_gtin/.test(e.sql ?? ''))).toBe(false)
    const w = tuWrites()
    expect(w).toHaveLength(1)
    expect(w[0].params).toEqual([3, GTIN, 'S', 7, 501])
  })

  it('g) recusas que já existem (categoria fora de ordem, produto gravado como serviço): nada em tb_merchandise_trade_unit (guarda)', async () => {
    mockState.categorySynced = false
    expect((await post('k-tu-g1', body({ measureAbbreviation: 'UNT', codebar: GTIN }))).status).toBe(409)
    mockState.categorySynced = true
    mockState.storedKind = 'S'
    expect((await post('k-tu-g2', body({ measureAbbreviation: 'UNT', codebar: GTIN }))).status).toBe(409)
    expect(tuSql()).toEqual([])
  })
})
