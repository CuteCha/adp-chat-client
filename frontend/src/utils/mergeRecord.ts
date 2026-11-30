/**
 * 归约层 —— 从 utils/mergeRecord-v2.ts 搬运而来（去掉 widget/questionnaire 相关分支）。
 * text.delta 不再逐事件做 old + delta 全量字符串复制，而是先按
 * 「记录 | 消息 | 内容槽位」分片累积，由调用方按帧 flush 一次。
 */

import type { Content, Message, Record, SseEvent } from '../sse/types'

type PendingDelta = {
  recordId: string
  messageId: string
  contentIndex: number
  chunks: string[]
}

/** 尚未落到 Record.Text 的增量分片（跨帧缓冲） */
const pendingDeltas = new Map<string, PendingDelta>()

/** RecordId 上游全局唯一，用它避免会话 Id 落位前后 key 漂移 */
function deltaKey(recordId: string, messageId: string, contentIndex: number) {
  return `${recordId}\u0000${messageId}\u0000${contentIndex}`
}

/** 把累积的 text.delta 一次性写回 records；写回时创建新对象，保证 React.memo 能感知变化 */
export function flushPendingTextDeltas(records: Record[]): boolean {
  if (!pendingDeltas.size) return false
  let changed = false
  for (const [key, pending] of pendingDeltas) {
    const recordIndex = records.findIndex((r) => (r.RecordId ?? '') === pending.recordId)
    // 多会话并行流式时，别的会话的分片由它自己的 flush 处理，不能在这里丢掉
    if (recordIndex === -1) continue
    const record = records[recordIndex]
    const messages = record.Messages ? [...record.Messages] : []
    const messageIndex = messages.findIndex((m) => m.MessageId === pending.messageId)
    if (messageIndex === -1) continue
    const message = messages[messageIndex]
    const contents = message.Contents ? [...message.Contents] : []
    const base = contents[pending.contentIndex] ?? { Type: 'text', Text: '' }
    contents[pending.contentIndex] = {
      ...base,
      Text: (base.Text ?? '') + pending.chunks.join(''),
    }
    messages[messageIndex] = { ...message, Contents: contents }
    records[recordIndex] = { ...record, Messages: messages }
    pendingDeltas.delete(key)
    changed = true
  }
  return changed
}

export function applySseEventToRecord(event: SseEvent, current?: Record): Record | undefined {
  switch (event.Type) {
    case 'request_ack':
      return mergeRecord(current, event.RequestAck, true)
    case 'response.created':
    case 'response.processing':
    case 'response.completed':
      return mergeRecord(current, event.Response, event.Type === 'response.completed')
    case 'message.added':
      return upsertMessage(current, event.Message)
    case 'message.processing':
    case 'message.done':
      return upsertMessage(current, event.Message)
    case 'content.added':
      return addContent(current, event.MessageId, event.ContentIndex, event.Content)
    case 'reference.added':
      return addReference(current, event.MessageId, event.ContentIndex, event.Reference)
    case 'text.delta':
      return appendTextDelta(current, event.MessageId, event.ContentIndex, event.Text)
    default:
      return current
  }
}

function mergeRecord(current: Record | undefined, incoming: Record, replaceMessages: boolean): Record {
  const merged: Record = { ...(current ?? incoming), ...incoming }
  if (incoming.Messages === undefined && current?.Messages) {
    merged.Messages = current.Messages
  } else if (replaceMessages && incoming.Messages !== undefined) {
    merged.Messages = incoming.Messages
  }
  if (incoming.Procedures === undefined && current?.Procedures) merged.Procedures = current.Procedures
  if (incoming.StatInfo === undefined && current?.StatInfo) merged.StatInfo = current.StatInfo
  if (incoming.ExtraInfo === undefined && current?.ExtraInfo) merged.ExtraInfo = current.ExtraInfo
  return merged
}

function upsertMessage(current: Record | undefined, incoming: Message): Record | undefined {
  if (!current) return undefined
  const messages = current.Messages ? [...current.Messages] : []
  const idx = messages.findIndex((msg) => msg.MessageId === incoming.MessageId)
  if (idx === -1) {
    messages.push(incoming)
  } else {
    const existing = messages[idx]
    messages[idx] = {
      ...existing,
      ...incoming,
      Contents: incoming.Contents ?? existing.Contents,
      ExtraInfo: incoming.ExtraInfo
        ? { ...(existing.ExtraInfo ?? {}), ...incoming.ExtraInfo }
        : existing.ExtraInfo,
    }
  }
  return { ...current, Messages: messages }
}

function addContent(
  current: Record | undefined,
  messageId: string,
  contentIndex: number,
  content: Content,
): Record | undefined {
  if (!current) return undefined
  const { message, messages, messageIndex } = ensureMessage(current, messageId)
  if (!message) return { ...current, Messages: messages }
  const contents = message.Contents ? [...message.Contents] : []
  const existing = contents[contentIndex]
  contents[contentIndex] = existing ? { ...existing, ...content } : content
  messages[messageIndex] = { ...message, Contents: contents }
  return { ...current, Messages: messages }
}

function appendTextDelta(
  current: Record | undefined,
  messageId: string,
  contentIndex: number,
  text: string,
): Record | undefined {
  if (!current) return undefined
  const recordId = current.RecordId ?? ''
  const key = deltaKey(recordId, messageId, contentIndex)
  let pending = pendingDeltas.get(key)
  if (!pending) {
    pending = { recordId, messageId, contentIndex, chunks: [] }
    pendingDeltas.set(key, pending)
  }
  pending.chunks.push(text)

  // 只在内容槽位还不存在时建一个空壳；正文由 flushPendingTextDeltas 一次性写入
  const { message, messages, messageIndex } = ensureMessage(current, messageId)
  if (!message) return { ...current, Messages: messages }
  const contents = message.Contents ? [...message.Contents] : []
  if (!contents[contentIndex]) {
    contents[contentIndex] = { Type: 'text', Text: '' }
    messages[messageIndex] = { ...message, Contents: contents }
    return { ...current, Messages: messages }
  }
  return current
}

function addReference(
  current: Record | undefined,
  messageId: string,
  contentIndex: number,
  reference: NonNullable<Content['References']>[number],
): Record | undefined {
  if (!current) return undefined
  const { message, messages, messageIndex } = ensureMessage(current, messageId)
  if (!message) return { ...current, Messages: messages }
  const contents = message.Contents ? [...message.Contents] : []
  const base: Content = contents[contentIndex] ?? { Type: 'text', Text: '' }
  contents[contentIndex] = { ...base, References: upsertReference(base.References ?? [], reference) }
  messages[messageIndex] = { ...message, Contents: contents }
  return { ...current, Messages: messages }
}

function ensureMessage(current: Record, messageId: string) {
  const messages = current.Messages ? [...current.Messages] : []
  let messageIndex = messages.findIndex((msg) => msg.MessageId === messageId)
  if (messageIndex === -1) {
    messages.push({
      MessageId: messageId,
      Type: 'notice',
      Name: '',
      Title: '',
      Status: 'processing',
      StatusDesc: '',
      Contents: [],
    })
    messageIndex = messages.length - 1
  }
  return { message: messages[messageIndex], messages, messageIndex }
}

function upsertReference(references: NonNullable<Content['References']>, incoming: NonNullable<Content['References']>[number]) {
  const next = [...references]
  const key = referenceKey(incoming)
  const idx = next.findIndex((r) => referenceKey(r) === key)
  if (idx === -1) {
    next.push(incoming)
  } else {
    next[idx] = { ...next[idx], ...incoming }
  }
  return next
}

function referenceKey(reference: NonNullable<Content['References']>[number]): string {
  return (
    reference.Id ||
    reference.DocRefer?.ReferBizId ||
    reference.QaRefer?.ReferBizId ||
    reference.Url ||
    `${reference.Index ?? ''}:${reference.Name ?? ''}`
  )
}
