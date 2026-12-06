/**
 * ENT.E7.P1 — montagem do UPSERT de tb_entity_tax: a coluna ausente (undefined)
 * fica fora do ON DUPLICATE KEY UPDATE e entra no INSERT com o padrão.
 */
import { buildEntityTaxUpsert } from '../modules/sync/sync.entity-tax'

const COLS = ['consumer', 'tax_regime', 'by_pass_st', 'ind_ie_dest', 'iss_exigibilidade',
  'iss_process_nr', 'iss_retido', 'iss_ind_inc_fiscal', 'auto_send_invoice', 'auto_send_invoice_just_xml']
const FALLBACK: Record<string, unknown> = {
  consumer: 'N', tax_regime: null, by_pass_st: 'N', ind_ie_dest: null, iss_exigibilidade: null,
  iss_process_nr: null, iss_retido: 'N', iss_ind_inc_fiscal: 'N', auto_send_invoice: 'N',
  auto_send_invoice_just_xml: 'N',
}
const cols = (values: Record<string, unknown>) =>
  COLS.map(column => ({ column, value: values[column], fallback: FALLBACK[column] }))
const update = (sql: string) => sql.split('ON DUPLICATE KEY UPDATE')[1]

describe('buildEntityTaxUpsert', () => {
  it('nenhuma coluna presente: o UPDATE só reativa e carimba; o INSERT leva os padrões', () => {
    const { sql, params } = buildEntityTaxUpsert(50, 7, cols({}))
    expect(update(sql).replace(/\s+/g, ' ').trim()).toBe("deleted = 'N', updated_at = NOW()")
    expect(params).toEqual([50, 7, ...COLS.map(c => FALLBACK[c])])
  })

  it('uma coluna presente: só ela no UPDATE; o valor dela no INSERT', () => {
    const { sql, params } = buildEntityTaxUpsert(50, 7, cols({ ind_ie_dest: '9' }))
    expect(update(sql).replace(/\s+/g, ' ').trim())
      .toBe("ind_ie_dest = VALUES(ind_ie_dest), deleted = 'N', updated_at = NOW()")
    expect(params).toEqual([50, 7, 'N', null, 'N', '9', null, null, 'N', 'N', 'N', 'N'])
  })

  it('as dez presentes (nulo conta como presente): todas no UPDATE, na ordem', () => {
    const values = {
      consumer: 'S', tax_regime: null, by_pass_st: 'S', ind_ie_dest: '1', iss_exigibilidade: '01',
      iss_process_nr: null, iss_retido: 'S', iss_ind_inc_fiscal: 'S', auto_send_invoice: 'S',
      auto_send_invoice_just_xml: 'S',
    }
    const { sql, params } = buildEntityTaxUpsert(50, 7, cols(values))
    expect(update(sql).replace(/\s+/g, ' ').trim()).toBe(
      COLS.map(c => `${c} = VALUES(${c})`).join(', ') + ", deleted = 'N', updated_at = NOW()")
    expect(params).toEqual([50, 7, ...COLS.map(c => (values as Record<string, unknown>)[c])])
    expect(sql).toMatch(/INSERT INTO tb_entity_tax\s+\(id, tb_institution_id, consumer, tax_regime/)
  })
})
