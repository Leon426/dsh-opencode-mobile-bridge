import { OpenCodeBridge } from './lib/bridge.js'

export const name = 'opencode-mobile-bridge'
export const inject = ['sessionController', 'agents', 'llm', 'agentDefaultModel', 'attachments', 'webServer']

/**
 * Host-only DSH plugin. The bridge listens on its own port so the phone can
 * reach it directly; the pairing page is restricted to this computer.
 */
export async function apply(ctx, config) {
  const bridge = new OpenCodeBridge(ctx, config)
  await bridge.start()
  ctx.effect(() => () => bridge.dispose())
}
