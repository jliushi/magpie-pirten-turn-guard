import { userInput } from './review.mjs'

// The tool entry and the gateway hook share this module in Magpie's host.
// Only the independent worker pool registers a route, once per Codex turn.
const routes = new Map()

export function watchWorker({id, thread, model}, check) {
  const route = {
    id, model, check,
    recheck() {
      checkTurn({route, session:thread, key:route.request}, 0)
    },
    close() {
      clearTimeout(route.timer)
      if (routes.get(thread) === route) routes.delete(thread)
    }
  }
  routes.get(thread)?.close()
  routes.set(thread, route)
  return route
}

function inputEvidence(body) {
  if (body?.previous_response_id || !Array.isArray(body?.input)) return
  let rules = false, tasks = 0
  for (const item of body.input) {
    if (item?.role !== 'user' || (item.type && item.type !== 'message')) continue
    const input = userInput(item.content)
    rules ||= input.rules
    if (input.task) tasks++
  }
  return {rules, tasks, tools:Array.isArray(body.tools) && body.tools.length > 0}
}

export function workerRequest(body, ctx, session) {
  const route = routes.get(session)
  if (!route || !ctx.state || ctx.agent !== 'pirten_guard' || ctx.protocol !== 'responses' ||
      (ctx.model || body?.model) !== route.model || ctx.signal?.aborted) return
  // The hook's kind is "subagent" or empty, unlike usage.kind. Never infer
  // ownership from kind, a project directory or the most recent chat.
  clearTimeout(route.timer)
  route.timer = undefined
  route.request = Symbol()
  ctx.state.worker = {session, route, key:route.request}
  if (!route.first) ctx.state.worker.input = inputEvidence(body)
}

function checkTurn(request, delay) {
  const {route, session} = request
  const current = () => routes.get(session) === route && route.request === request.key
  if (!current() || route.timer) return
  route.timer = setTimeout(async () => {
    if (!current()) return
    // A reply may be visible before Codex commits the turn. Stop checking
    // as soon as another request, a normal notification or a close arrives.
    // A transient local read failure must not lose the final notification.
    const running = await route.check().catch(() => true)
    if (!current()) return
    route.timer = undefined
    if (running) checkTurn(request, 2000)
  }, delay)
  route.timer.unref?.()
}

export function workerResponse(reply, ctx) {
  const request = ctx.state?.worker
  if (!request || ctx.signal?.aborted || routes.get(request.session) !== request.route) return
  const {route, input} = request
  const completed = ctx.success === true && reply?.status === 'completed' && !reply.error
  if (completed && input && !route.first && typeof reply.id === 'string' && reply.id) {
    route.first = {responseId:reply.id, ...input}
  }
  // A model response may just be a tool invocation. Only Codex can confirm
  // the end of a turn. Let its normal notification win, then check for loss.
  if (completed && Array.isArray(reply.output) &&
      !reply.output.some(item => item?.type === 'message' && item.phase !== 'commentary')) return
  checkTurn(request, 350)
}
