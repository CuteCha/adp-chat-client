/**
 * 对话状态中心：唯一的流式状态机。
 * 事件流 → applySseEventToRecord（纯函数归约）→ records（渲染源）
 *
 * 状态按会话隔离：每个会话（含尚未落 Id 的新任务 pending-N）各自持有
 * records / questionnaire / AbortController / streaming。
 * 切换会话只是切换 activeId，后台会话的 SSE 连接继续消费，
 * 直到任务正常结束 —— 切走不会停止任务，可多会话并行跑任务。
 *
 * 三条上行通道最终都落到 sendContents：
 *   文本 / 附件（file content） / 反问澄清提交（questionnaire content）
 */

import type {
  Content,
  Questionnaire,
  QuestionnaireAnswer,
  Record as RecordV2,
  SseEvent,
} from '../sse/types'
import { applySseEventToRecord, flushPendingTextDeltas } from '../utils/mergeRecord'
import { buildQuestionnairePayload, pickQuestionnaireContent } from '../utils/questionnaire'
import { fetchSSE } from '../sse/fetchSSE'
import { fetchMessages, sendMessage } from '../api'
import { createStore, useStoreVersion } from './store'

const PLACEHOLDER_USER = 'placeholder-user'

/** 上行附件：客户端上传 + 文档解析后的结果 */
export interface AttachedFile {
  name: string
  size: number
  url: string
  ext: string
  docId?: string
}

/** 上行 Content：传出时统一 cast 到协议类型 */
interface OutgoingContent {
  Type: string
  [key: string]: unknown
}

/** 单个会话的完整运行状态（后台流同样写入这里） */
interface ConvState {
  records: RecordV2[]
  questionnaire: Record<string, { submitted: boolean; answers: QuestionnaireAnswer[] | null }>
  controller: AbortController | null
  streaming: boolean
  /** 流已结束但末条回答带着未回答的澄清卡 → 任务挂起等用户输入，不算完成 */
  awaitingClarify: boolean
}

/** 会话 Id → 状态；新任务在会话 Id 落位前用 pending-N 作为 key */
const states: Record<string, ConvState> = {}
const store = createStore()

let pendingSeq = 0

function createState(): ConvState {
  return { records: [], questionnaire: {}, controller: null, streaming: false, awaitingClarify: false }
}

/** 写入路径：不存在则创建 */
function getState(key: string): ConvState {
  const existing = states[key]
  if (existing) return existing
  states[key] = createState()
  return states[key]
}

/** 只读路径（读取时不要产生写入副作用） */
function peekState(key: string): ConvState | undefined {
  return states[key]
}

/** pending-N → ''，真实会话 → 原样 */
function realId(key: string): string {
  return key.startsWith('pending-') ? '' : key
}

/** 当前查看的会话 key（pending key 或真实会话 Id） */
let activeKey = `pending-${++pendingSeq}`
/** 分享视图：非 null 时整屏只读展示该快照 */
let shareRecords: RecordV2[] | null = null

let error = ''
/** 新建会话 / 会话活跃时间变化时自增，侧栏据此刷新列表 */
let conversationVersion = 0

// ---------------------------------------------------------------------------
// 对外派生：当前查看会话的渲染源
// ---------------------------------------------------------------------------

function currentRecords(): RecordV2[] {
  return shareRecords ? shareRecords : peekState(activeKey)?.records ?? []
}
/** 当前查看会话的真实会话 Id；新任务未落位 / 分享视图为 '' */
function currentConversationId(): string {
  return shareRecords ? '' : realId(activeKey)
}
function isStreaming(): boolean {
  return !shareRecords && !!peekState(activeKey)?.streaming
}
/** 所有正在流式的会话 Id（含后台）→ 侧栏转圈 */
function currentStreamingIds(): string[] {
  return Object.entries(states)
    .filter(([, s]) => s.streaming)
    .map(([k]) => realId(k))
    .filter(Boolean)
}
/** 仍在"进行中"的会话（流式中 或 等待用户澄清）→ 侧栏转圈保持 */
function currentActiveIds(): string[] {
  return Object.entries(states)
    .filter(([, s]) => s.streaming || s.awaitingClarify)
    .map(([k]) => realId(k))
    .filter(Boolean)
}
function currentQuestionnaireState(): ConvState['questionnaire'] {
  return peekState(activeKey)?.questionnaire ?? {}
}

/** 会话 Id 落位回调（新任务的首条消息触发），参数：(真实会话Id, 发起时的 key) */
const newConversationHandlers: Array<(id: string, key: string) => void> = []
export function onNewConversation(handler: (id: string, key: string) => void): () => void {
  newConversationHandlers.push(handler)
  return () => {
    const index = newConversationHandlers.indexOf(handler)
    if (index >= 0) newConversationHandlers.splice(index, 1)
  }
}

function upsert(state: ConvState, record: RecordV2) {
  const idx = state.records.findIndex((r) => r.RecordId === record.RecordId)
  if (idx >= 0) {
    state.records[idx] = record
  } else {
    state.records.push(record)
  }
}

/** ctx：每条流独立的游标（并发流不能共享 currentRecordId；key 会随会话 Id 落位而迁移） */
type StreamCtx = { currentRecordId: string; key: string }

function handleEvent(event: SseEvent, ctx: StreamCtx) {
  // message.done / content.added 等事件会携带上游最终 Contents，先把缓冲的
  // text.delta 写回，避免与最终正文重复或丢失。response.processing 不动 Messages，
  // 无需打断按帧合并。
  if (event.Type !== 'text.delta' && event.Type !== 'response.processing') {
    flushPendingTextDeltas(getState(ctx.key).records)
  }
  const key = ctx.key
  const state = getState(key)
  switch (event.Type) {
    case 'conversation': {
      const newId = event.Payload.Id
      // 新任务：把 pending 状态整体搬到真实会话 Id 下（流继续在后台跑）
      if (event.Payload.IsNewConversation && key !== newId) {
        states[newId] = state
        delete states[key]
        if (activeKey === key) activeKey = newId
        ctx.key = newId // 后续事件跟随真实会话 Id
        newConversationHandlers.forEach((fn) => fn(newId, key))
        conversationVersion++ // 侧栏刷新出新会话
      }
      return
    }
    case 'request_ack': {
      // 用户消息：用上游返回的正式记录替换本地占位
      const idx = state.records.findIndex((r) => r.RecordId === PLACEHOLDER_USER)
      if (idx >= 0) {
        state.records[idx] = applySseEventToRecord(event, state.records[idx]) ?? event.RequestAck
      } else {
        upsert(state, event.RequestAck)
      }
      return
    }
    case 'response.created':
    case 'response.processing':
    case 'response.completed': {
      ctx.currentRecordId = event.Response.RecordId
      const existing = state.records.find((r) => r.RecordId === ctx.currentRecordId)
      const next = applySseEventToRecord(event, existing)
      if (next) upsert(state, next)
      return
    }
    default: {
      const recordId = (event as { RecordId?: string }).RecordId || ctx.currentRecordId
      const existing = state.records.find((r) => r.RecordId === recordId)
      const next = applySseEventToRecord(event, existing)
      if (next) upsert(state, next)
    }
  }
}

/** 所有上行的统一出口（key 缺省 = 当前查看的会话） */
async function sendContents(contents: OutgoingContent[], key = activeKey) {
  const state = getState(key)
  if (state.streaming) return
  error = ''

  if (contents.some((c) => c.Type === 'text' || c.Type === 'file')) {
    state.records.push({
      Role: 'user',
      RecordId: PLACEHOLDER_USER,
      ConversationId: realId(key),
      Status: 'success',
      Messages: [
        {
          Type: 'question',
          MessageId: PLACEHOLDER_USER,
          Name: 'question',
          Title: '用户提问',
          Status: 'success',
          Contents: contents as unknown as Content[],
        },
      ],
    })
  }

  state.streaming = true
  const controller = new AbortController()
  state.controller = controller
  store.bump()

  const ctx: StreamCtx = { currentRecordId: '', key }

  /**
   * 高频 SSE 事件（尤其 text.delta）按帧合并通知：
   * 内存状态实时更新，但每帧最多触发一次 React 渲染，避免长消息流把主线程压死。
   * 关键状态变化（会话落位 / 回答完成 / 错误）仍立即通知。
   */
  let notifyFrame: number | null = null
  const flushAndNotify = (immediate = false) => {
    if (immediate) {
      if (notifyFrame !== null) {
        cancelAnimationFrame(notifyFrame)
        notifyFrame = null
      }
      flushPendingTextDeltas(state.records)
      store.bump()
      return
    }
    if (notifyFrame !== null) return
    notifyFrame = requestAnimationFrame(() => {
      notifyFrame = null
      flushPendingTextDeltas(state.records)
      store.bump()
    })
  }

  await fetchSSE(
    () =>
      sendMessage(
        { Contents: contents as never, ConversationId: realId(key) || undefined },
        controller.signal,
      ),
    {
      success: (event) => {
        handleEvent(event, ctx)
        flushAndNotify(
          event.Type === 'response.created' ||
            event.Type === 'response.completed' ||
            event.Type === 'conversation' ||
            event.Type === 'request_ack' ||
            event.Type === 'error',
        )
      },
      fail: (msg) => {
        // abort 属于用户主动停止，不算错误
        if (controller.signal.aborted) return
        error = typeof msg === 'string' ? msg : '对话失败'
        flushAndNotify(true)
      },
      complete: () => {
        // 流收尾：取消尚未触发的帧，立即把剩余 delta 落到正文
        if (notifyFrame !== null) {
          cancelAnimationFrame(notifyFrame)
          notifyFrame = null
        }
        flushPendingTextDeltas(getState(ctx.key).records)
        // 会话 Id 可能已在流中途落位，用最终 key 收尾
        const finalState = getState(ctx.key)
        finalState.streaming = false
        finalState.controller = null
        // 流结束但末条回答带着未回答的澄清卡 → 任务挂起等用户输入（不算完成）
        const last = finalState.records[finalState.records.length - 1]
        finalState.awaitingClarify =
          !!last &&
          last.Role !== 'user' &&
          (last.Messages ?? []).some((m) => !!pickQuestionnaireContent(m.Contents)) &&
          !finalState.questionnaire[last.RecordId]?.submitted
        // 后台会话完成时也刷新侧栏（活跃时间 / 后端标题）
        conversationVersion++
        store.bump()
      },
    },
  )
}

function send(text: string, files: AttachedFile[] = []) {
  const key = activeKey
  const state = getState(key)
  if (state.streaming || (!text.trim() && !files.length)) return Promise.resolve()
  const contents: OutgoingContent[] = [{ Type: 'text', Text: text }]
  for (const file of files) {
    contents.push({
      Type: 'file',
      File: {
        DocId: file.docId || '0',
        FileName: file.name,
        FileUrl: file.url,
        FileSize: String(file.size),
        FileType: file.ext,
      },
    })
  }
  return sendContents(contents, key)
}

/** 澄清提交：上行 questionnaire content（跳过则是纯文本「跳过」） */
async function submitQuestionnaire(
  raw: Questionnaire,
  answers: QuestionnaireAnswer[],
  recordId: string,
) {
  const key = activeKey
  const state = getState(key)
  state.awaitingClarify = false
  state.questionnaire = {
    ...state.questionnaire,
    [recordId]: { submitted: true, answers },
  }
  store.bump()
  await sendContents([{ Type: 'questionnaire', Questionnaire: buildQuestionnairePayload(raw, answers) }], key)
}

async function skipQuestionnaire(recordId: string) {
  const key = activeKey
  const state = getState(key)
  state.awaitingClarify = false
  state.questionnaire = {
    ...state.questionnaire,
    [recordId]: { submitted: true, answers: null },
  }
  store.bump()
  await send('跳过')
}

/** 仅停止当前查看会话的任务；后台会话不受影响 */
function stop() {
  const state = getState(activeKey)
  state.controller?.abort()
  state.controller = null
  state.streaming = false
  store.bump()
}

async function loadHistory(id: string) {
  // 切换会话绝不停掉正在跑的任务：只切换视图
  shareRecords = null
  activeKey = id
  error = ''
  const state = getState(id)
  // 已在内存（含后台流式中的会话）→ 直接展示实时 records，不重拉
  if (state.records.length || state.streaming) {
    store.bump()
    return
  }
  store.bump()
  try {
    const data = await fetchMessages(id)
    state.records = data.Records ?? []
  } catch (e) {
    error = e instanceof Error ? e.message : '历史消息加载失败'
  }
  store.bump()
}

function newChat() {
  // 不 stop()：旧会话的任务继续在后台执行
  shareRecords = null
  activeKey = `pending-${++pendingSeq}`
  error = ''
  store.bump()
}

/** 分享视图：整屏只读快照 */
function openShareView(list: RecordV2[]) {
  shareRecords = list
  store.bump()
}

export function setChatError(message: string): void {
  error = message
  store.bump()
}

export function getActiveKey(): string {
  return activeKey
}

/** 宿主的对话状态（组件内使用） */
export function useChat() {
  useStoreVersion(store)
  return {
    records: currentRecords(),
    conversationId: currentConversationId(),
    activeKey,
    streaming: isStreaming(),
    streamingIds: currentStreamingIds(),
    activeIds: currentActiveIds(),
    error,
    conversationVersion,
    questionnaireState: currentQuestionnaireState(),
    send,
    sendContents,
    submitQuestionnaire,
    skipQuestionnaire,
    stop,
    loadHistory,
    newChat,
    openShareView,
  }
}
