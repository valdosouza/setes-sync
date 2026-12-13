/**
 * ENT.E8.P1 (D-AU28) — as partes puras do aplicador da conta `setes_sync` (`scripts/apply-grants.ts`): argumentos,
 * contas, validador de schema, `_` escapado, seção de teste fora da produção e a senha nunca mostrada. Sem banco.
 */
import {
  SERVICE_ACCOUNT, assertAccounts, buildPlan, escapeGrantDbName, isValidTenantSchema, maskSecret,
  parseApplyArgs, parseGrantsFile, readGrantsFile,
} from '@shared/db/grants-plan'

const SECRET = 'segredo-de-teste-123'

describe('aplicador — argumentos e contas', () => {
  it('ensaio por padrão; --vai, --producao e --trocar-senha ligam cada um', () => {
    expect(parseApplyArgs([])).toEqual({ apply: false, production: false, changePassword: false })
    expect(parseApplyArgs(['--vai', '--producao', '--trocar-senha'])).toEqual({ apply: true, production: true, changePassword: true })
  })
  it('argumento desconhecido é recusado', () => {
    expect(() => parseApplyArgs(['--sim'])).toThrow(/desconhecido/)
  })
  it.each([
    [{ user: 'setes', password: 'x', adminUser: 'setes' }, /tem de ser 'setes_sync'/],
    [{ user: 'setes_sync', password: 'x', adminUser: 'setes_sync' }, /não pode ser a administrativa/],
    [{ user: 'setes_sync', password: 'x', adminUser: undefined }, /administrativa/],
    [{ user: 'setes_sync', password: '', adminUser: 'setes' }, /Falta a senha/],
  ])('recusa contas %p', (acc, msg) => {
    expect(() => assertAccounts(acc)).toThrow(msg)
  })
  it('aceita setes_sync com senha e administrativa diferente', () => {
    expect(() => assertAccounts({ user: 'setes_sync', password: 'x', adminUser: 'setes' })).not.toThrow()
  })
})

describe('aplicador — schema de cliente', () => {
  it.each(['setes_setes', 'setes_andre_piai', 'setes_s4_web', 'setes_a1'])('aceita %p', n => {
    expect(isValidTenantSchema(n)).toBe(true)
  })
  it.each(['setes_central', 'setes_', 'Setes_x', 'setes_X', 'setes_a;b', 'setes_a\n', 'setes_a b', 'setes_a%', 'setes-a',
    'outro_x', '', null, 'setes_' + 'a'.repeat(59)])('recusa %p', n => {
    expect(isValidTenantSchema(n)).toBe(false)
  })
  it('escapa o _ (curinga em GRANT de banco) e recusa nome fora do validador', () => {
    expect(escapeGrantDbName('setes_andre_piai')).toBe('setes\\_andre\\_piai')
    expect(() => escapeGrantDbName('setes_central')).toThrow(/recusado/)
  })
})

describe('aplicador — o plano a partir do ops/grants.sql', () => {
  const sections = readGrantsFile()

  it('o arquivo tem as quatro seções e a conta é a setes_sync@%', () => {
    expect(sections.conta).toEqual([`CREATE USER IF NOT EXISTS '${SERVICE_ACCOUNT}'@'%' IDENTIFIED BY '<SENHA_SETES_SYNC>'`])
    expect(sections.central.length).toBeGreaterThan(20)
    expect(sections['somente-fora-de-producao']).toHaveLength(2)
    expect(sections['por-schema']).toEqual([`GRANT SELECT, INSERT, UPDATE ON \`__SCHEMA__\`.* TO '${SERVICE_ACCOUNT}'@'%'`])
  })

  it('a senha vai como parâmetro e nunca no texto mostrado', () => {
    const plan = buildPlan(sections, { schemas: ['setes_setes'], production: false, password: SECRET, changePassword: true })
    for (const st of plan) {
      expect(st.display).not.toContain(SECRET)
      expect(st.sql).not.toContain(SECRET)
    }
    const withPw = plan.filter(st => st.params.includes(SECRET))
    expect(withPw.map(st => st.sql)).toEqual([
      `CREATE USER IF NOT EXISTS '${SERVICE_ACCOUNT}'@'%' IDENTIFIED BY ?`,
      `ALTER USER '${SERVICE_ACCOUNT}'@'%' IDENTIFIED BY ?`,
    ])
    expect(withPw.every(st => st.display.includes("'***'"))).toBe(true)
  })

  it('sem --trocar-senha não há ALTER USER', () => {
    const plan = buildPlan(sections, { schemas: [], production: false, password: SECRET })
    expect(plan.some(st => /ALTER USER/.test(st.sql))).toBe(false)
  })

  it('fora de produção leva a seção de teste; com --producao não', () => {
    const dev = buildPlan(sections, { schemas: [], production: false, password: SECRET })
    const prod = buildPlan(sections, { schemas: [], production: true, password: SECRET })
    expect(dev.some(st => /tb_sync_test_session/.test(st.sql))).toBe(true)
    expect(prod.some(st => /tb_sync_test_/.test(st.sql))).toBe(false)
    expect(prod.some(st => /\bCREATE\b/.test(st.sql) && !/^CREATE USER/.test(st.sql))).toBe(false)
  })

  it('um GRANT por schema, com o _ escapado; schema recusado derruba o plano', () => {
    const plan = buildPlan(sections, { schemas: ['setes_setes', 'setes_andre_piai'], production: true, password: SECRET })
    expect(plan.filter(st => /\.\* TO/.test(st.sql)).map(st => st.sql)).toEqual([
      "GRANT SELECT, INSERT, UPDATE ON `setes\\_setes`.* TO 'setes_sync'@'%'",
      "GRANT SELECT, INSERT, UPDATE ON `setes\\_andre\\_piai`.* TO 'setes_sync'@'%'",
    ])
    expect(() => buildPlan(sections, { schemas: ['setes_central'], production: true, password: SECRET })).toThrow(/recusado/)
  })

  it('comando sem seção ou seção desconhecida no arquivo é recusado', () => {
    expect(() => parseGrantsFile('GRANT SELECT ON x.y TO a;')).toThrow(/fora de seção/)
    expect(() => parseGrantsFile('-- @@outra\nGRANT SELECT ON x.y TO a;')).toThrow(/desconhecida/)
  })

  it('maskSecret tira a senha da mensagem do motor', () => {
    expect(maskSecret(`near '${SECRET}' at line 1`, SECRET)).toBe("near '***' at line 1")
  })
})
