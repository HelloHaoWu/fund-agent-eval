import { randomUUID } from 'node:crypto'

export const name = 'topic9-conversation-history'

export function apply(ctx, { messages }) {
  let loaded = false
  ctx.on('agent/created', ({ agent }) => {
    if (loaded || agent.session.meta?.delegationDepth > 0) return
    loaded = true
    for (const { role, text } of messages) {
      const content = [{ type: 'text', text }]
      if (role === 'user') {
        agent.session.append('user/message', {
          id: randomUUID(), role, source: { kind: 'user' }, content,
        }, { surfaceOp: 'append' })
      } else {
        agent.session.append('assistant/message', {
          turn: 0, step: 0,
          message: { id: randomUUID(), role, source: { kind: 'model', provider: 'recorded', model: 'recorded' }, content },
        }, { surfaceOp: 'append' })
      }
    }
  })
}
