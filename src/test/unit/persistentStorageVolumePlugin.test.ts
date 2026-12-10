/* eslint-disable require-await -- in-memory test doubles implement an async interface synchronously */
import { expect } from 'chai'

import type { OceanNodeConfig } from '../../@types/OceanNode.js'
import {
  DEFAULT_VOLUME_PLUGIN,
  assertVolumePluginAvailable,
  checkVolumePluginForConfig,
  dockerDaemonEndpoint,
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
    it('matches exactly (both untagged default to :latest)', () => {
      expect(
        pluginNameMatches('rclone/docker-volume-rclone', 'rclone/docker-volume-rclone')
      ).to.equal(true)
    })
    it('matches the documented --alias install (installed rclone:latest vs configured rclone)', () => {
      expect(pluginNameMatches('rclone:latest', 'rclone')).to.equal(true)
    })
    it('treats the tag as significant: :amd64 install does not match an untagged ref', () => {
      // Docker normalizes an untagged name to :latest, so `:amd64` ≠ untagged (→ :latest). The
      // operator must set volumePlugin to the exact installed name including its tag.
      expect(
        pluginNameMatches(
          'rclone/docker-volume-rclone:amd64',
          'rclone/docker-volume-rclone'
        )
      ).to.equal(false)
      expect(
        pluginNameMatches(
          'rclone/docker-volume-rclone:amd64',
          'rclone/docker-volume-rclone:amd64'
        )
      ).to.equal(true)
    })
    it('does not mistake a registry port for a tag', () => {
      expect(
        pluginNameMatches('localhost:5000/rclone:latest', 'localhost:5000/rclone')
      ).to.equal(true)
      expect(
        pluginNameMatches('localhost:5000/rclone:v2', 'localhost:5000/rclone')
      ).to.equal(false)
    })
    it('does NOT treat a non-alias full install as the default rclone', () => {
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

  describe('dockerDaemonEndpoint', () => {
    it('returns the socket path for a socket-only connection', () => {
      expect(dockerDaemonEndpoint({ socketPath: '/var/run/docker.sock' })).to.equal(
        '/var/run/docker.sock'
      )
    })
    it('prefers host:port (the client the engine ends up using) over a socket path', () => {
      // C2DEngineDocker builds a socket client first, then overwrites it with a TCP client when
      // host+port are set — so when both exist the TCP endpoint is the one actually in use.
      expect(
        dockerDaemonEndpoint({
          socketPath: '/var/run/docker.sock',
          protocol: 'https',
          host: 'dockerd.internal',
          port: 2376
        })
      ).to.equal('dockerd.internal:2376')
    })
    it('returns undefined when neither is set', () => {
      expect(dockerDaemonEndpoint({})).to.equal(undefined)
      expect(dockerDaemonEndpoint(undefined)).to.equal(undefined)
    })
  })

  describe('assertVolumePluginAvailable', () => {
    const okClient = (plugins: Array<{ Name: string; Enabled: boolean }>) => ({
      listPlugins: async () => plugins
    })

    it('resolves when the plugin is installed and enabled (exact name incl. tag)', async () => {
      await assertVolumePluginAvailable(
        okClient([{ Name: 'rclone/docker-volume-rclone:amd64', Enabled: true }]),
        'rclone/docker-volume-rclone:amd64'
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
          'rclone/docker-volume-rclone:amd64'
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

    it('throws naming the endpoint of the daemon missing the plugin', async () => {
      // Labels carry the real daemon endpoint (as index.ts derives via dockerDaemonEndpoint), so the
      // failure points at the daemon the operator must fix.
      let caught: any
      try {
        await checkVolumePluginForConfig(cfg(), [
          { docker: okClient(installed), label: 'docker engine /var/run/docker.sock' },
          { docker: okClient([]), label: 'docker engine dockerd.internal:2376' }
        ])
      } catch (e: any) {
        caught = e
      }
      expect(caught, 'expected a missing-plugin error').to.be.an('error')
      expect(caught.message).to.contain('not installed')
      expect(caught.message).to.contain('dockerd.internal:2376')
    })
  })
})
