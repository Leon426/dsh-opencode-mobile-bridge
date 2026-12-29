import { modelRef } from './wire.js'

function variants(model) {
  return (model.reasoning?.efforts || []).filter(e => typeof e?.id === 'string' && e.id).map(({ id }) => ({ id }))
}

/**
 * Describe DSH's live model catalog in the shape OpenCode Mobile's /api/model reads.
 * Models that fail to list (for example a signed-out provider) are skipped.
 */
export async function readModelCatalog(ctx) {
  let providers = []
  try {
    providers = await ctx.llm.listProviders() || []
  } catch {
    providers = []
  }
  const settled = await Promise.allSettled(providers.map(async (provider) => {
    const models = await ctx.llm.listModels(provider.id) || []
    return { provider, models }
  }))
  const data = []
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue
    const { provider, models } = result.value
    for (const model of models) {
      const inputs = Array.isArray(model.inputModalities) ? [...model.inputModalities] : ['text']
      if (!inputs.includes('text')) inputs.unshift('text')
      data.push({
        id: model.id,
        modelID: model.id,
        providerID: provider.id,
        canonical: provider.id,
        name: model.name || model.id,
        enabled: true,
        status: 'active',
        capabilities: { input: inputs },
        variants: variants(model),
      })
    }
  }
  // listModels omits provider-specific effort choices. Bound the fan-out.
  if (ctx.llm.resolveModelInfo) {
    const signal = AbortSignal.timeout(5000)
    const pending = data.values()
    await Promise.all(Array.from({ length: Math.min(6, data.length) }, async () => {
      for (const entry of pending) {
        if (signal.aborted) break
        try {
          const info = await ctx.llm.resolveModelInfo(entry.providerID, entry.id, signal)
          if (info.reasoning?.efforts) entry.variants = variants(info)
        } catch { /* A catalog entry remains selectable without optional metadata. */ }
      }
    }))
  }
  return { providers, data }
}

export function defaultModelPayload(models, selection) {
  if (!selection || !selection.provider || !selection.model) return null
  const found = models.find((item) => item.providerID === selection.provider && item.modelID === selection.model)
  if (found) return found
  return {
    id: selection.model,
    modelID: selection.model,
    providerID: selection.provider,
    canonical: selection.provider,
    name: selection.model,
    enabled: true,
    status: 'active',
    capabilities: { input: ['text'] },
    variants: [],
  }
}

export function modelRefFromSelection(selection) {
  return modelRef(selection)
}
