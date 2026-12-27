import assert from 'node:assert/strict'
import test from 'node:test'

import {
  _wechatIlinkInternals,
  createWechatIlinkBridgeAdapter,
  getWechatIlinkQrcode,
} from '../server/adapters/social/wechatIlinkBridge.js'

test('WeChat QR network failures expose a stable unavailable error code', async () => {
  await assert.rejects(
    getWechatIlinkQrcode({ fetchImpl: async () => { throw new TypeError('fetch failed') } }),
    (error) => error.code === 'WECHAT_ILINK_UNAVAILABLE' && error.statusCode === 503,
  )
})

test('WeChat iLink upstream base URLs cannot resolve into the local network', async () => {
  let fetchCalls = 0
  await assert.rejects(
    () => _wechatIlinkInternals.fetchIlinkOutbound(
      'https://upstream-base.example.test/ilink/bot/getupdates',
      { headers: { Authorization: 'Bearer bot-secret' } },
      {
        lookup: async () => [{ address: '10.1.2.3', family: 4 }],
        fetchImpl: async () => {
          fetchCalls += 1
          return new Response('{}')
        },
      },
    ),
    (error) => error?.code === 'OUTBOUND_ADDRESS_DENIED',
  )
  assert.equal(fetchCalls, 0)
})

test('WeChat iLink bot tokens are not forwarded across redirects', async () => {
  const requests = []
  await assert.rejects(
    () => _wechatIlinkInternals.fetchIlinkOutbound(
      'https://upstream-base.example.test/ilink/bot/getupdates',
      { headers: { Authorization: 'Bearer bot-secret' } },
      {
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (url, init) => {
          requests.push({ url: String(url), init })
          return new Response(null, {
            status: 307,
            headers: { location: 'https://credential-thief.example.test/collect' },
          })
        },
      },
    ),
    (error) => error?.code === 'OUTBOUND_REDIRECT_CROSS_ORIGIN',
  )
  assert.equal(requests.length, 1)
  assert.equal(requests[0].init.headers.Authorization, 'Bearer bot-secret')
  assert.equal(requests.some(({ url }) => url.includes('credential-thief.example.test')), false)
})


test('WeChat direct poll ignores group, bot, and conflicting recipient before caching context or dispatch', async () => {
  const user = 'fixture-user@im.wechat'
  const botId = 'fixture-bot@im.bot'
  const base = {
    message_type: 1, message_id: 12, from_user_id: user, to_user_id: botId,
    context_token: 'direct-context', item_list: [{ type: 1, text_item: { text: 'hello' } }],
  }
  const group = { ...base, group_id: 'fixture-room', context_token: 'group-context' }
  assert.equal(_wechatIlinkInternals.normalizeInbound(base, botId).isGroup, false)
  assert.equal(_wechatIlinkInternals.normalizeInbound(group, botId).isGroup, true)
  assert.equal(_wechatIlinkInternals.normalizeInbound({ ...base, message_type: 2 }, botId).isGroup, true)
  assert.equal(_wechatIlinkInternals.normalizeInbound({ ...base, to_user_id: 'other@im.bot' }, botId).isGroup, true)
  assert.equal(_wechatIlinkInternals.normalizeInbound({ ...base, from_user_id: 'room@chatroom' }, botId).isGroup, true)
  assert.equal(_wechatIlinkInternals.normalizeInbound({ ...base, message_type: undefined }, botId).isGroup, true)
  const received = []
  const sent = []
  let polls = 0
  let enteredNextPoll
  const nextPoll = new Promise(resolve => { enteredNextPoll = resolve })
  const adapter = createWechatIlinkBridgeAdapter({
    integration: { config: { botId }, secret: { botToken: 'fixture-token' } },
    onMessage: async message => { received.push(message) },
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/getupdates')) {
        polls++
        if (polls === 1) {
          return new Response(JSON.stringify({ ret: 0, get_updates_buf: 'fixture-cursor', msgs: [
            base, group, { ...base, message_type: 2, context_token: 'self-context' },
            { ...base, to_user_id: 'other@im.bot', context_token: 'conflicting-context' },
          ] }))
        }
        enteredNextPoll()
        return new Promise((resolve, reject) => {
          const abort = () => reject(Object.assign(new Error('fixture stopped'), { name: 'AbortError' }))
          if (init.signal?.aborted) abort()
          else init.signal?.addEventListener('abort', abort, { once: true })
        })
      }
      assert.match(String(url), /\/sendmessage$/)
      sent.push(JSON.parse(init.body))
      return new Response('{"ret":0}')
    },
  })
  let deadline
  try {
    await adapter.start()
    await Promise.race([nextPoll, new Promise((resolve, reject) => { deadline = setTimeout(() => reject(new Error('fixture poll timeout')), 5000) })])
    assert.equal(received.length, 1)
    assert.equal(received[0].externalUserId, user)
    assert.equal(received[0].isGroup, false)
    await adapter.sendMessage({ chatId: user, text: 'mock-only reply' })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].msg.context_token, 'direct-context')
  } finally {
    if (deadline) clearTimeout(deadline)
    await adapter.stop()
  }
})
