import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import {
  apiBase,
  apply,
  confirmationReason,
  CredentialStore,
  DeviceLogin,
  DSH_CLIENT_ID,
  GetnoteApi,
  parseJson,
} from '../lib/index.js'

const here = dirname(fileURLToPath(import.meta.url))

function fakeFetch(handler) {
  const calls = []
  const impl = async (url, init = {}) => {
    const u = new URL(url)
    const call = {
      method: init.method,
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      headers: init.headers ?? {},
      body: init.body ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    const [status, body] = await handler(call)
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }
  return { impl, calls }
}

async function tempStore() {
  const dir = await mkdtemp(join(tmpdir(), 'getnote-dsh-'))
  return new CredentialStore(join(dir, 'nested', 'credentials.json'))
}

async function harness(handler, { loggedIn = true } = {}) {
  const store = await tempStore()
  if (loggedIn) await store.save({ apiKey: 'gk_test', clientId: DSH_CLIENT_ID })
  const fetch = fakeFetch(handler)
  const api = new GetnoteApi({
    apiUrl: 'https://api.example.test',
    clientId: DSH_CLIENT_ID,
    store,
    timeoutMs: 5_000,
    fetchImpl: fetch.impl,
    env: {},
  })
  const login = new DeviceLogin(api, async () => {})
  const tools = new Map()
  const hooks = []
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool) } },
    skills: { registerProvider() {} },
    effect() {},
    on(name, fn) { hooks.push([name, fn]) },
  }
  apply(ctx, { apiUrl: 'https://api.example.test', clientId: DSH_CLIENT_ID, timeoutMs: 5_000 }, { api, login })
  const run = (name, args = {}) => tools.get(name).execute(args, { signal: new AbortController().signal })
  return { tools, hooks, run, calls: fetch.calls, store, login }
}

const ok = data => [200, { success: true, data }]

test('bundles only the DSH-specific guidance skill', async () => {
  const skills = await readdir(join(here, '..', 'skills'))
  assert.deepEqual(skills, ['getnote-dsh'])
})

test('registers the full tool set without any CLI dependency', async () => {
  const { tools } = await harness(() => ok({}))
  assert.deepEqual([...tools.keys()].sort(), [
    'getnote_add_note_tags',
    'getnote_append_note',
    'getnote_auth_status',
    'getnote_delete_note',
    'getnote_generate_user_profile',
    'getnote_get_memory_assets',
    'getnote_get_note',
    'getnote_get_user_profile',
    'getnote_kb_add_notes',
    'getnote_kb_remove_notes',
    'getnote_list_kb_notes',
    'getnote_list_knowledge_bases',
    'getnote_list_note_tags',
    'getnote_list_notes',
    'getnote_login',
    'getnote_logout',
    'getnote_note_outline',
    'getnote_note_section',
    'getnote_quota',
    'getnote_read_notes',
    'getnote_remove_note_tag',
    'getnote_save',
    'getnote_search',
    'getnote_share_note',
    'getnote_task_status',
    'getnote_update_note',
  ])
})

test('apiBase accepts host, /open and full prefix forms', () => {
  assert.equal(apiBase('https://openapi.biji.com'), 'https://openapi.biji.com/open/api/v1')
  assert.equal(apiBase('https://x.test/open/'), 'https://x.test/open/api/v1')
  assert.equal(apiBase('https://x.test/open/api/v1'), 'https://x.test/open/api/v1')
})

test('sends auth headers and unwraps the success envelope', async () => {
  const h = await harness(() => ok({ notes: [{ id: '1896830231705320746' }], next_cursor: 'c2' }))
  const out = JSON.parse(await h.run('getnote_list_notes', { limit: 5, cursor: 'c1' }))
  assert.equal(out.notes[0].id, '1896830231705320746')
  const call = h.calls[0]
  assert.equal(call.path, '/open/api/v1/resource/note/list')
  assert.deepEqual(call.query, { limit: '5', cursor: 'c1' })
  assert.equal(call.headers.Authorization, 'Bearer gk_test')
  assert.equal(call.headers['X-Client-ID'], DSH_CLIENT_ID)
})

test('filtered listing uses page_size', async () => {
  const h = await harness(() => ok({ notes: [] }))
  await h.run('getnote_list_notes', { note_type: 'meeting', source: 'vendor_moan' })
  assert.deepEqual(h.calls[0].query, { page_size: '20', note_type: 'meeting', source: 'vendor_moan' })
})

test('search routes to knowledge recall and supports snippets', async () => {
  const h = await harness(() => ok({ results: [] }))
  await h.run('getnote_search', { query: 'agent', limit: 3 })
  await h.run('getnote_search', { query: 'agent', knowledge_base_id: 'kb1', snippet_chars: 200 })
  assert.equal(h.calls[0].path, '/open/api/v1/resource/recall')
  assert.deepEqual(h.calls[0].body, { query: 'agent', top_k: 3 })
  assert.equal(h.calls[1].path, '/open/api/v1/resource/recall/knowledge')
  assert.deepEqual(h.calls[1].body, { query: 'agent', top_k: 10, response_mode: 'snippet', max_snippet_chars: 200, topic_id: 'kb1' })
  await assert.rejects(h.run('getnote_search', { query: 'x', limit: 11 }), RangeError)
})

test('save picks note type from content', async () => {
  const h = await harness(() => ok({ id: 'n1' }))
  await h.run('getnote_save', { content: 'hello', tags: ['a'], idempotency_key: 'k-1' })
  await h.run('getnote_save', { content: 'https://example.com/a' })
  await h.run('getnote_save', { image_urls: ['https://img.test/1.png'], content: 'caption' })
  assert.deepEqual(h.calls[0].body, { note_type: 'plain_text', content: 'hello', tags: ['a'], client_request_id: 'k-1' })
  assert.deepEqual(h.calls[1].body, { note_type: 'link', link_url: 'https://example.com/a' })
  assert.deepEqual(h.calls[2].body, { note_type: 'img_text', image_urls: ['https://img.test/1.png'], content: 'caption' })
  await assert.rejects(h.run('getnote_save', { image_urls: ['/tmp/a.png'] }), /https/)
  await assert.rejects(h.run('getnote_save', {}), /content or image_urls/)
  await assert.rejects(h.run('getnote_save', { content: 'x', idempotency_key: '中文' }), /idempotency_key/)
})

test('write tools send the documented payloads', async () => {
  const h = await harness(() => ok({}))
  await h.run('getnote_update_note', { note_id: 'n1', title: 't' })
  await h.run('getnote_add_note_tags', { note_id: 'n1', tags: [' a ', 'a', 'b'] })
  await h.run('getnote_remove_note_tag', { note_id: 'n1', tag_id: 't9' })
  await h.run('getnote_delete_note', { note_id: 'n1' })
  await h.run('getnote_share_note', { note_id: 'n1', exclude_audio: true })
  await h.run('getnote_kb_add_notes', { topic_id: 'kb', note_ids: ['n1', 'n1', 'n2'] })
  await h.run('getnote_kb_remove_notes', { topic_id: 'kb', note_ids: ['n2'] })
  assert.deepEqual(h.calls.map(c => [c.path.replace('/open/api/v1/resource', ''), c.body]), [
    ['/note/update', { id: 'n1', title: 't' }],
    ['/note/tags/add', { note_id: 'n1', tags: ['a', 'b'] }],
    ['/note/tags/delete', { note_id: 'n1', tag_id: 't9' }],
    ['/note/delete', { note_id: 'n1' }],
    ['/note/sharing', { note_id: 'n1', share_exclude_audio: true }],
    ['/knowledge/note/batch-add', { topic_id: 'kb', note_ids: ['n1', 'n2'] }],
    ['/knowledge/note/remove', { topic_id: 'kb', note_ids: ['n2'] }],
  ])
  await assert.rejects(h.run('getnote_update_note', { note_id: 'n1' }), /title, content, or tags/)
})

test('destructive tools ask for confirmation, others pass through', async () => {
  assert.match(confirmationReason('getnote_delete_note', { note_id: 'n1' }), /删除/)
  assert.match(confirmationReason('getnote_share_note', { note_id: 'n1' }), /公开分享/)
  assert.match(confirmationReason('getnote_update_note', { note_id: 'n1', content: 'x' }), /替换正文/)
  assert.match(confirmationReason('getnote_kb_remove_notes', { topic_id: 'k', note_ids: ['a'] }), /移出知识库/)
  assert.equal(confirmationReason('getnote_update_note', { note_id: 'n1', title: 't' }), undefined)
  assert.equal(confirmationReason('getnote_save', { content: 'x' }), undefined)

  const h = await harness(() => ok({}))
  const [, hook] = h.hooks.find(([name]) => name === 'tools/pre-execute')
  assert.equal((await hook({ name: 'getnote_delete_note', arguments: { note_id: 'n1' } }, () => 'next')).kind, 'ask')
  assert.equal(await hook({ name: 'getnote_get_note', arguments: { note_id: 'n1' } }, () => 'next'), 'next')
})

test('API errors surface message; 401 asks to log in again', async () => {
  const h = await harness(({ path }) => path.endsWith('/note/detail')
    ? [400, { success: false, error: { code: 10001, message: 'note not found' } }]
    : [401, { success: false, error: { code: 10004, message: 'invalid api key' } }])
  await assert.rejects(h.run('getnote_get_note', { note_id: 'x' }), /note not found/)
  await assert.rejects(h.run('getnote_list_notes'), /getnote_login/)
})

test('not logged in: tools tell the model to call getnote_login', async () => {
  const h = await harness(() => ok({}), { loggedIn: false })
  await assert.rejects(h.run('getnote_search', { query: 'x' }), /getnote_login/)
  assert.match(await h.run('getnote_auth_status'), /Not authorized/)
  assert.equal(h.calls.length, 0)
})

test('device login returns the link and stores the key with 0600 permissions', async () => {
  let polls = 0
  const h = await harness(({ path, body }) => {
    if (path.endsWith('/oauth/device/code')) {
      assert.deepEqual(body, { client_id: DSH_CLIENT_ID })
      return ok({ code: 'dc1', user_code: 'ABCD', verification_uri: 'https://auth.test/x', expires_in: 600, interval: 1 })
    }
    if (path.endsWith('/oauth/token')) {
      assert.deepEqual(body, { grant_type: 'device_code', client_id: DSH_CLIENT_ID, code: 'dc1' })
      polls += 1
      if (polls < 2) return [400, { success: false, error: { code: 'authorization_pending', message: 'authorization_pending' } }]
      return ok({ client_id: DSH_CLIENT_ID, api_key: 'gk_new', expires_at: 1900000000 })
    }
    return ok({})
  }, { loggedIn: false })

  const text = await h.run('getnote_login')
  assert.match(text, /https:\/\/auth\.test\/x/)
  assert.match(text, /ABCD/)
  assert.doesNotMatch(text, /gk_/)
  await h.login.wait()
  assert.equal(h.login.lastResult, 'authorized')
  assert.equal((await h.store.load()).apiKey, 'gk_new')
  assert.equal((await stat(h.store.path)).mode & 0o777, 0o600)
  assert.doesNotMatch(await h.run('getnote_auth_status'), /gk_/)
  assert.match(await h.run('getnote_login'), /Already authorized/)

  await h.run('getnote_logout')
  assert.equal(await h.store.load(), undefined)
  await assert.rejects(readFile(h.store.path))
})

test('device login reports rejection', async () => {
  const h = await harness(({ path }) => path.endsWith('/oauth/device/code')
    ? ok({ code: 'dc', user_code: 'U', verification_uri: 'https://auth.test/y', expires_in: 600, interval: 1 })
    : [400, { success: false, error: { code: 'rejected', message: 'rejected' } }], { loggedIn: false })
  await h.run('getnote_login')
  await h.login.wait()
  assert.equal(h.login.lastResult, 'rejected')
  assert.match(await h.run('getnote_auth_status'), /rejected/)
})

test('keeps 64-bit note IDs exact', async () => {
  assert.deepEqual(
    parseJson('{"id":1927369631023030586,"n":12,"f":-1.5e3,"s":"x\\"1927369631023030586","a":[9007199254740993]}'),
    { id: '1927369631023030586', n: 12, f: -1500, s: 'x"1927369631023030586', a: ['9007199254740993'] },
  )
  const h = await harness(() => [200, '{"success":true,"data":{"id":1927369631023030586,"note_id":"1927369631023030586"}}'])
  assert.match(await h.run('getnote_save', { content: 'x' }), /"id": "1927369631023030586"/)
})

test('unfiltered list is trimmed to limit with a continuation cursor', async () => {
  const notes = Array.from({ length: 20 }, (_, i) => ({ note_id: String(100 - i) }))
  const h = await harness(() => ok({ notes, has_more: true, next_cursor: '81' }))
  const out = JSON.parse(await h.run('getnote_list_notes', { limit: 3 }))
  assert.deepEqual(out.notes.map(n => n.note_id), ['100', '99', '98'])
  assert.equal(out.next_cursor, '98')
  assert.equal(out.has_more, true)
})

test('quota tool and quota/membership error guidance', async () => {
  const h = await harness(({ path }) => {
    if (path.endsWith('/rate-limit/quota')) return ok({ read: { daily: { limit: 100, used: 1, remaining: 99 } } })
    if (path.endsWith('/recall')) return [429, { success: false, error: { code: 10202, message: 'quota exceeded', reason: 'daily_exceeded', retry_after_seconds: 3600 } }]
    return [403, { success: false, error: { code: 10201, message: 'OpenAPI 仅对会员开放', reason: 'not_member' } }]
  })
  assert.match(await h.run('getnote_quota'), /remaining/)
  await assert.rejects(h.run('getnote_search', { query: 'x' }), e => /3600 seconds/.test(e.message) && /Do not retry/.test(e.message) && /getnote_quota/.test(e.message))
  await assert.rejects(h.run('getnote_get_note', { note_id: '1' }), /checkout/)
})

test('note list, detail and knowledge notes keep generation_status when present and omit it when absent', async () => {
  const notes = [
    { note_id: '3', title: 'new', content: '', generation_status: 'generating' },
    { note_id: '2', title: 'done', content: 'body', generation_status: 'completed' },
    { note_id: '1', title: 'legacy', content: 'old server' },
  ]
  const h = await harness(({ path }) => path.endsWith('/note/detail')
    ? ok({ note: notes[0] })
    : ok({ notes, has_more: false, next_cursor: '' }))
  const unfiltered = JSON.parse(await h.run('getnote_list_notes', { limit: 2 }))
  assert.deepEqual(unfiltered.notes.map(n => n.generation_status), ['generating', 'completed'])
  const filtered = JSON.parse(await h.run('getnote_list_notes', { source: 'web' }))
  assert.deepEqual(filtered.notes.map(n => n.generation_status), ['generating', 'completed', undefined])
  assert.equal('generation_status' in filtered.notes[2], false)
  const kb = JSON.parse(await h.run('getnote_list_kb_notes', { topic_id: 'kb' }))
  assert.equal(kb.notes[0].generation_status, 'generating')
  assert.equal('generation_status' in kb.notes[2], false)
  const detail = JSON.parse(await h.run('getnote_get_note', { note_id: '3' }))
  assert.equal(detail.note.generation_status, 'generating')
  for (const name of ['getnote_list_notes', 'getnote_get_note', 'getnote_list_kb_notes']) {
    assert.match(h.tools.get(name).description, /generation_status/)
  }
})

test('compact list uses verified page contract without legacy trimming', async () => {
  const data={response_mode:'compact',max_response_bytes:18432,response_budget_scope:'data_utf8_json',notes:[{note_id:'9007199254740993'}],pagination:{has_more:true,next_cursor:'opaque'}}
  const {run,calls}=await harness(()=>[200,{success:true,meta:{capabilities:['response.compact.v1']},data}])
  const r=JSON.parse(await run('getnote_list_notes',{limit:10,response_mode:'compact',source:'dedao'}))
  assert.equal(calls[0].query.page_size,'10');assert.equal(calls[0].query.limit,undefined)
  assert.equal(calls[0].query.source,'dedao');assert.equal(r.pagination.next_cursor,'opaque');assert.equal(r.cursor,undefined)
})
test('compact search and batch preserve opt-in and fail closed on old server', async()=>{
 const data={response_mode:'compact',max_response_bytes:18432,response_budget_scope:'data_utf8_json',pending_ids:['1'],partial:true}
 const {run,calls}=await harness(()=>[200,{success:true,meta:{capabilities:['response.compact.v1']},data}])
 await run('getnote_search',{query:'工作',response_mode:'compact',snippet_chars:400,knowledge_base_id:'kb'})
 assert.equal(calls[0].body.response_mode,'compact');assert.equal(calls[0].body.topic_id,'kb')
 await run('getnote_read_notes',{note_ids:['1'],response_mode:'compact',max_total_chars:8000})
 assert.equal(calls[1].body.response_mode,'compact');assert.equal(calls[1].body.max_total_chars,8000)
 const old=await harness(()=>ok({notes:[]}));await assert.rejects(old.run('getnote_list_notes',{response_mode:'compact'}),/acknowledge/)
 const large=await harness(()=>[200,{success:true,meta:{capabilities:['response.compact.v1']},data:{...data,content:'中'.repeat(10000)}}]);await assert.rejects(large.run('getnote_read_notes',{note_ids:['1'],response_mode:'compact'}),/budget/)
})

test('compact rejects legacy h/c envelope without weakening legacy compatibility', async () => {
  const h = await harness(() => [200, { h: { c: 0 }, c: { notes: [] } }])
  assert.deepEqual(JSON.parse(await h.run('getnote_list_notes', {})).notes, [])
  await assert.rejects(h.run('getnote_list_notes', { response_mode: 'compact' }), /acknowledge/)
  assert.equal(h.calls.length, 2)
})


test('profile and counts have separate routes, no account selector',async()=>{
 const h=await harness(()=>ok({profile_available:false,profile_unavailable_reason:'not_generated'}));
 await h.run('getnote_get_user_profile');await h.run('getnote_get_memory_assets');
 assert.deepEqual(h.calls.map(c=>c.path),['/open/api/v1/resource/user/profile','/open/api/v1/resource/user/memory-assets']);
 assert(h.calls.every(c=>Object.keys(c.query).length===0));
 await assert.rejects(h.run('getnote_get_user_profile',{uid:'123'}),/No user identifiers/);
 await assert.rejects(h.run('getnote_get_memory_assets',{uid:'123'}),/No user identifiers/);
 assert.equal(h.calls.length,2);
});
test('profile generation uses the confirmation hook and posts only for the authorized account', async () => {
  const tool = 'getnote_generate_user_profile'
  const h = await harness(() => ok({ persona_status: 'generating' }))
  assert.match(confirmationReason(tool, {}), /首次生成/)
  await assert.rejects(h.run(tool, { uid: '123' }), /No arguments accepted/)
  assert.equal(h.calls.length, 0)
  assert.equal(JSON.parse(await h.run(tool)).persona_status, 'generating')
  assert.equal(h.calls.length, 1)
  const [request] = h.calls
  assert.equal(request.method, 'POST')
  assert.equal(request.path, '/open/api/v1/resource/user/profile/generate')
  assert.deepEqual(request.query, {})
  assert.deepEqual(request.body, {})
})

test('append sends exactly one conditional write, preserves content and operation ID',async()=>{
 const h=await harness(()=>[409,{success:false,error:{code:10000,reason:'note_version_conflict',message:'conflict'}}]);
 const args={note_id:'1922071641760757698',content:'\n新增进展\n',expected_version:0,client_request_id:'append:123'};
 await assert.rejects(h.run('getnote_append_note',args));assert.equal(h.calls.length,1);assert.deepEqual(h.calls[0].body,args);
 assert.match(confirmationReason('getnote_append_note',args),/追加/);
 await assert.rejects(h.run('getnote_append_note',{...args,client_request_id:'中文'}));assert.equal(h.calls.length,1);
});
test('title/tag filters remain literal and reject ignored filters',async()=>{
 const h=await harness(()=>ok({notes:[],applied_filters:{title:' 100%_周报 ',title_match:'exact',tag_id:'9'}}));
 await h.run('getnote_list_notes',{title:' 100%_周报 ',tag_id:'9'});
 assert.equal(h.calls[0].query.title,' 100%_周报 ');assert.equal(h.calls[0].query.title_match,'exact');
 const ignored=await harness(()=>ok({notes:[]}));await assert.rejects(ignored.run('getnote_list_notes',{title:'周报'}),/did not apply/);
 await h.run('getnote_list_kb_notes',{topic_id:'kb',title:' 100%_周报 ',tag_id:'9'});
 assert.equal(h.calls[1].query.title,' 100%_周报 ');
 assert.equal(h.calls[1].query.topic_id,'kb');
 await assert.rejects(ignored.run('getnote_list_kb_notes',{topic_id:'kb',title:'周报'}),/did not apply/);
 await assert.rejects(h.run('getnote_list_notes',{title_match:'prefix'}),/requires title/);
});

test('device sources pass through without an implicit note type', async () => {
  const h = await harness(() => ok({ notes: [] }))
  for (const source of ['getseed', 'recording_station', 'earphones', 'vendor_moan', 'earclip']) {
    await h.run('getnote_list_notes', { source })
    assert.deepEqual(h.calls.at(-1).query, { page_size: '20', source })
  }
})

test('opt-in note fields are separate from filters and retain string cursors', async () => {
  const include = 'classification,read_status'
  const note = { source: 'vendor_moan', classification: { source: 'recording_station' } }
  const h = await harness(() => ok({ notes: [note], partial: true, warnings: ['children_count_unavailable'] }))
  const page = JSON.parse(await h.run('getnote_list_notes', { include, cursor: 'd1.abc', limit: 2 }))
  assert.deepEqual(h.calls[0].query, { page_size: '2', cursor: 'd1.abc', include })
  assert.deepEqual(page.notes[0], note)
  assert.equal(page.partial, true)
  await h.run('getnote_get_note', { note_id: '123', include })
  assert.deepEqual(h.calls[1].query, { id: '123', include })
  await assert.rejects(h.run('getnote_get_note', { note_id: '123', include: 'unknown' }), /include/i)
  assert.equal(h.calls.length, 2)
})
