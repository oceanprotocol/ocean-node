/* eslint-disable require-await -- in-memory test doubles implement an async interface synchronously */
import { expect } from 'chai'

import type { OceanNodeConfig } from '../../@types/OceanNode.js'
import {
  DEFAULT_VOLUME_PLUGIN,
  assertVolumePluginAvailable,
  checkVolumePluginForConfig,
  getConfiguredVolumePlugin,
  pluginNameMatches
} from '../../components/persistentStorage/volumePlugin.js'

function cfg(volumePlugin?: unknown): OceanNodeConfig {
  return {
    persistentStorage: {
      enabled: true,
      type: 's3',
      options: { volumePlugin }
    }
  } as unknown as OceanNodeConfig
}

describe('persistent storage volume-plugin gate (unit)', () => {
  describe('getConfiguredVolumePlugin', () => {
    it('defaults when unset', () => {
      expect(getConfiguredVolumePlugin(cfg())).to.equal(DEFAULT_VOLUME_PLUGIN)
    })
    it('defaults when blank or non-string', () => {
      expect(getConfiguredVolumePlugin(cfg('   '))).to.equal(DEFAULT_VOLUME_PLUGIN)
      expect(getConfiguredVolumePlugin(cfg(42))).to.equal(DEFAULT_VOLUME_PLUGIN)
    })
    it('returns the configured value, trimmed', () => {
      expect(getConfiguredVolumePlugin(cfg('  my/plugin  '))).to.equal('my/plugin')
    })
  })

  describe('pluginNameMatches', () => {
    it('matches exactly', () => {
      expect(
        pluginNameMatches('rclone/docker-volume-rclone', 'rclone/docker-volume-rclone')
      ).to.equal(true)
    })
    it('ignores the arch :tag suffix', () => {
      expect(
        pluginNameMatches(
          'rclone/docker-volume-rclone:amd64',
          'rclone/docker-volume-rclone'
        )
      ).to.equal(true)
    })
    it('matches the documented --alias install (installed rclone:latest vs configured rclone)', () => {
      expect(pluginNameMatches('rclone:latest', 'rclone')).to.equal(true)
    })
    it('does NOT treat a non-alias full install as the default rclone', () => {
      // Docker resolves the exact driver name, not a repo-path segment: a full-name install does
      // not satisfy the default `rclone`; the operator must set volumePlugin to the exact name.
      expect(pluginNameMatches('rclone/docker-volume-rclone', 'rclone')).to.equal(false)
      expect(pluginNameMatches('rclone:latest', 'rclone/docker-volume-rclone')).to.equal(
        false
      )
    })
    it('does not match a different plugin', () => {
      expect(pluginNameMatches('rexray/s3fs', 'rclone/docker-volume-rclone')).to.equal(
        false
      )
    })
    it('is false for empty names', () => {
      expect(pluginNameMatches('', 'rclone')).to.equal(false)
      expect(pluginNameMatches('rclone', '')).to.equal(false)
    })
  })

  describe('assertVolumePluginAvailable', () => {
    const okClient = (plugins: Array<{ Name: string; Enabled: boolean }>) => ({
      listPlugins: async () => plugins
    })

    it('resolves when the plugin is installed and enabled', async () => {
      await assertVolumePluginAvailable(
        okClient([{ Name: 'rclone/docker-volume-rclone:amd64', Enabled: true }]),
        'rclone/docker-volume-rclone'
      )
    })

    it('resolves matching by alias (installed rclone:latest, configured default rclone)', async () => {
      await assertVolumePluginAvailable(
        okClient([{ Name: 'rclone:latest', Enabled: true }]),
        'rclone'
      )
    })

    it('throws when the plugin is not installed', async () => {
      // Capture the rejection outside the try so a resolved promise cannot be mistaken for the
      // expected error (an in-try expect.fail would be caught and swallowed below).
      let caught: any
      try {
        await assertVolumePluginAvailable(okClient([]), 'rclone/docker-volume-rclone')
      } catch (e: any) {
        caught = e
      }
      expect(caught, 'expected a not-installed error').to.be.an('error')
      expect(caught.message).to.contain('not installed')
    })

    it('throws when the plugin is installed but disabled', async () => {
      let caught: any
      try {
        await assertVolumePluginAvailable(
          okClient([{ Name: 'rclone/docker-volume-rclone:amd64', Enabled: false }]),
          'rclone/docker-volume-rclone'
        )
      } catch (e: any) {
        caught = e
      }
      expect(caught, 'expected a disabled error').to.be.an('error')
      expect(caught.message.toLowerCase()).to.contain('disabled')
    })

    it('throws a clear error when the Docker daemon is unreachable', async () => {
      const failing = {
        listPlugins: async () => {
          throw new Error('connect ENOENT /var/run/docker.sock')
        }
      }
      let caught: any
      try {
        await assertVolumePluginAvailable(failing, 'rclone/docker-volume-rclone')
      } catch (e: any) {
        caught = e
      }
      expect(caught, 'expected an unreachable-daemon error').to.be.an('error')
      expect(caught.message.toLowerCase()).to.contain('unreachable')
    })

    it('times out a stalled listPlugins and reports it as unreachable', async () => {
      const hanging = {
        listPlugins: () => new Promise<never>(() => {}) // never settles
      }
      let caught: any
      try {
        await assertVolumePluginAvailable(hanging, 'rclone/docker-volume-rclone', {
          timeoutMs: 20
        })
      } catch (e: any) {
        caught = e
      }
      expect(caught, 'expected a timeout to surface as unreachable').to.be.an('error')
      expect(caught.message.toLowerCase()).to.contain('unreachable')
    })

    it('names the daemon in the failure via context', async () => {
      let caught: any
      try {
        await assertVolumePluginAvailable(okClient([]), 'rclone/docker-volume-rclone', {
          context: 'docker engine #2'
        })
      } catch (e: any) {
        caught = e
      }
      expect(caught.message).to.contain('docker engine #2')
    })
  })

  describe('checkVolumePluginForConfig (multi-daemon)', () => {
    const okClient = (plugins: Array<{ Name: string; Enabled: boolean }>) => ({
      listPlugins: async () => plugins
    })
    // cfg() sets no volumePlugin → the default `rclone` is expected, so the installed name must
    // normalize to `rclone` (the documented `--alias rclone` install shows `rclone:latest`).
    const installed = [{ Name: 'rclone:latest', Enabled: true }]

    it('is a no-op when persistent storage is disabled or not s3', async () => {
      const bad = okClient([]) // would throw if ever checked
      await checkVolumePluginForConfig(
        {
          persistentStorage: { enabled: false, type: 's3', options: {} }
        } as unknown as OceanNodeConfig,
        [{ docker: bad, label: 'x' }]
      )
      await checkVolumePluginForConfig(
        {
          persistentStorage: { enabled: true, type: 'localfs', options: {} }
        } as unknown as OceanNodeConfig,
        [{ docker: bad, label: 'x' }]
      )
    })

    it('resolves when every daemon has the plugin enabled', async () => {
      await checkVolumePluginForConfig(cfg(), [
        { docker: okClient(installed), label: 'docker engine #0' },
        { docker: okClient(installed), label: 'docker engine #1' }
      ])
    })

    it('throws naming the first daemon that is missing the plugin', async () => {
      let caught: any
      try {
        await checkVolumePluginForConfig(cfg(), [
          { docker: okClient(installed), label: 'docker engine #0' },
          { docker: okClient([]), label: 'docker engine #1' }
        ])
      } catch (e: any) {
        caught = e
      }
      expect(caught, 'expected a missing-plugin error').to.be.an('error')
      expect(caught.message).to.contain('not installed')
      expect(caught.message).to.contain('docker engine #1')
    })
  })
})
