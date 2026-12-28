import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { catalog, piModels, provider } from '../catalog.mjs'

export default async pi => {
  const file = join(homedir(), '.gemini-web-bridge', 'config.json')
  if (!existsSync(file)) return
  const { port, token, models } = JSON.parse(readFileSync(file, 'utf8'))
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) throw new Error('Invalid bridge configuration.')
  const baseUrl = 'http://127.0.0.1:' + port + '/v1'
  let lastKnown = piModels(models)
  async function refreshModels() {
    // Keep Pi usable offline or while the local gateway restarts.
    const live = await catalog(baseUrl, token, null, 2000, 'no-cache')
      .catch(() => catalog(baseUrl, token, null, 500, 'only-if-cached'))
      .catch(() => null)
    if (live?.models.length) lastKnown = piModels(live.models)
    return lastKnown
  }

  pi.registerProvider(provider, {
    name: 'Gemini Web', api: 'openai-completions', baseUrl,
    // Pi gives up after a few quick retries, so let the gateway wait out short account cooldowns.
    // Show the model's explanation of its thinking in the system language.
    // Pi reports invalid tool arguments to the model, so take them as written instead of failing the turn.
    headers: {
      'X-GWB-Wait': '600', 'X-GWB-Raw-Arguments': '1',
      'X-GWB-Thoughts': Intl.DateTimeFormat().resolvedOptions().locale.split('-')[0],
    },
    apiKey: token, authHeader: true, models: await refreshModels(), refreshModels,
  })
}
