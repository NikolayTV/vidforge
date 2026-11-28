import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { loadDotEnv, loadProductConfig } from '../lib/config.mjs'

describe('config and dotenv loading', () => {
  it('test_load_dotenv_reads_quoted_values_without_overwriting_existing_env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vidforge-env-'))
    const keyNew = 'VIDFORGE_TEST_KEY_NEW'
    const keyExisting = 'VIDFORGE_TEST_KEY_EXISTING'
    process.env[keyExisting] = 'from-shell'
    delete process.env[keyNew]
    writeFileSync(
      join(dir, '.env'),
      `# comment\n${keyNew}="secret-value"\n${keyExisting}=from-dotenv\n`,
    )

    try {
      loadDotEnv(dir)

      assert.equal(process.env[keyNew], 'secret-value')
      assert.equal(process.env[keyExisting], 'from-shell')
    } finally {
      delete process.env[keyNew]
      delete process.env[keyExisting]
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('test_load_product_config_reads_project_dotenv_even_with_external_config', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'vidforge-proj-'))
    const cfgDir = mkdtempSync(join(tmpdir(), 'vidforge-cfg-'))
    const keyProj = 'VIDFORGE_TEST_PROJ_ENV'
    const keyCfg = 'VIDFORGE_TEST_CFG_ENV'
    delete process.env[keyProj]
    delete process.env[keyCfg]
    writeFileSync(join(projectDir, '.env'), `${keyProj}=proj-val\n${keyCfg}=proj-wins\n`)
    writeFileSync(join(cfgDir, '.env'), `${keyCfg}=cfg-fallback\n`)
    writeFileSync(join(cfgDir, 'video.config.mjs'), 'export default { baseUrl: "https://example.test" }\n')

    try {
      const cfg = await loadProductConfig(projectDir, join(cfgDir, 'video.config.mjs'))

      assert.equal(cfg.baseUrl, 'https://example.test')
      assert.equal(process.env[keyProj], 'proj-val')
      assert.equal(process.env[keyCfg], 'proj-wins')
    } finally {
      delete process.env[keyProj]
      delete process.env[keyCfg]
      rmSync(projectDir, { recursive: true, force: true })
      rmSync(cfgDir, { recursive: true, force: true })
    }
  })
})
