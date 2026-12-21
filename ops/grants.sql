-- Conta própria do setes-sync no MySQL/MariaDB (setes-sync:ENT.E8.P1; D-AU28; PADROES_BANCO §11 regra 5).
--
-- NÃO rode este arquivo à mão: o aplicador `scripts/apply-grants.ts` (`npm run grants:apply`) lê este texto, põe a senha (de
-- DB_PASSWORD, nunca impressa), troca `__SCHEMA__` por cada schema de cliente que tem chave de sync e roda com a conta ADMINISTRATIVA
-- (DB_ADMIN_USER/DB_ADMIN_PASSWORD, só no ambiente do comando). Sem `--vai` ele só mostra o SQL. Nunca versione a senha real.
--
-- O que o serviço faz no banco (inventário do `src`, 2026-12-13) e só isso — cerca `src/__tests__/grants-fence.test.ts`:
--   * `setes_central`: a cadeia da entidade, os catálogos, o ator `tb_user` SEM credencial e o vínculo `kind='SYNC'`;
--   * schema de cliente: o papel e os movimentos (SELECT, INSERT, UPDATE — o sync só faz soft delete).
-- Nenhum DELETE, nenhuma DDL (fora o módulo de teste, só fora de produção), nenhum curinga: o curinga `setes\_%` casaria também
-- `setes_central` e todo schema sem chave (recusa (c) da D-AU26; escolha (a) do Valdo, 2026-12-13, "Sim, por schema (a)").
--
-- O gatilho de lista POSITIVA do vínculo (D-AU27, `auth-api ops/access-freeze-central.sql`, ligado na janela da A2) confere o NOME da
-- conta (`USER()`): esta conta é a `setes_sync` e entra lá como a conta do sync — só em linha `kind='SYNC'`.
--
-- O arquivo só SOMA: privilégio tirado daqui, ou schema de cliente desligado, pede REVOKE à mão.
-- Conferência antes de criar (o aplicador faz): nenhuma conta anônima (`''@...`) nem `setes_sync@localhost` — uma conexão por
-- `localhost` cairia nelas antes do `@'%'` (molde `auth-api ops/grants.sql` §4).

-- @@conta
CREATE USER IF NOT EXISTS 'setes_sync'@'%' IDENTIFIED BY '<SENHA_SETES_SYNC>';

-- @@central
-- Só leitura: a chave e a instituição (autenticação), endereço, banco, a zona do estabelecimento e as tabelas de imposto do /tax-rule.
GRANT SELECT ON `setes_central`.`tb_sync_api_key` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_institution` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_country` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_state` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_bank` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_interface` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_interface_has_config` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_tax_icms_nr` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_tax_icms_sn` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_deter_base_tax_icms` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_discharge_icms` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_deter_base_tax_icms_st` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_tax_ipi` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_tax_pis` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_tax_cofins` TO 'setes_sync'@'%';
GRANT SELECT ON `setes_central`.`tb_tax_ibscbs_classification` TO 'setes_sync'@'%';
-- A cidade que falta nasce como marcador (address.repository).
GRANT SELECT, INSERT ON `setes_central`.`tb_city` TO 'setes_sync'@'%';
-- A cadeia da entidade (D3/D4/D13) e os catálogos centrais.
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_entity` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_person` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_company` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_no_doc` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_mailing` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_entity_has_mailing` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_sync_conflict` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_address` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_phone` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_social_media` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_cfop` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_payment_types` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_brand` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_package` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE ON `setes_central`.`tb_measure` TO 'setes_sync'@'%';
-- As tabelas de ACESSO, por coluna. O ator do legado nasce SEM credencial: a conta não alcança `password`, `password_set_at`,
-- `password_author_role` nem `activation_key` (o INSERT não as cita; o padrão é NULL). O vínculo: sem UPDATE em `kind` (a conta não
-- troca o tipo da linha) e sem DELETE; o gatilho da janela restringe a escrita às linhas `kind='SYNC'`.
GRANT SELECT (`id`),
      INSERT (`id`, `active`, `created_at`, `updated_at`, `deleted`)
   ON `setes_central`.`tb_user` TO 'setes_sync'@'%';
GRANT SELECT (`tb_institution_id`, `tb_user_id`, `kind`, `deleted`),
      INSERT (`tb_institution_id`, `tb_user_id`, `kind`, `active`, `created_at`, `updated_at`, `deleted`),
      UPDATE (`active`, `deleted`, `updated_at`)
   ON `setes_central`.`tb_institution_has_user` TO 'setes_sync'@'%';

-- @@somente-fora-de-producao
-- O módulo `/api/test` (src/modules/test) cria e grava as tabelas de log da rodada de teste. O `CREATE TABLE IF NOT EXISTS` confere o
-- privilégio mesmo com a tabela pronta. Na PRODUÇÃO esta seção NÃO é aplicada (`--producao`): o `/api/test` sai e nada cria tabela
-- em `setes_central` fora das migrations do setes-api (`setes-sync:DEPLOY.E1.P2.T1`); GRANT de tabela também exige a tabela existir.
GRANT SELECT, INSERT, UPDATE, CREATE ON `setes_central`.`tb_sync_test_session` TO 'setes_sync'@'%';
GRANT SELECT, INSERT, UPDATE, CREATE ON `setes_central`.`tb_sync_test_log` TO 'setes_sync'@'%';

-- @@por-schema
-- Um bloco por schema de cliente com chave de sync (`tb_sync_api_key`, ativa ou não). O aplicador escreve o nome com o `_` escapado
-- (`setes\_setes`): em GRANT de banco o `_` é curinga. Cliente novo: rodar o aplicador uma vez, no ato de cadastrar a chave.
GRANT SELECT, INSERT, UPDATE ON `__SCHEMA__`.* TO 'setes_sync'@'%';
