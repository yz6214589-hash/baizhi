import test from 'node:test'
import assert from 'node:assert/strict'
import {filterNativePiModels as filter} from './catalog.mjs'
import {buildPiIsolatedRpcArgs} from './pi-runtime.mjs'

const ids = ['a/fast','b/long','c/fast','a/fast']
test('discover every provider and pin the active default',()=>{
  assert.deepEqual(filter(ids,undefined,'b/long'),['b/long','a/fast','c/fast'])
})
test('match keywords and qualified IDs across lines',()=>{
  assert.deepEqual(filter(ids,'FAST'),['a/fast','c/fast'])
  assert.deepEqual(filter(ids,'a/fast,missing\nb/long','b/long'),['b/long','a/fast'])
  assert.deepEqual(filter(ids,'missing'),[])
})
test('clearing filters restores the full catalog',()=>{
  assert.deepEqual(filter(ids,'  '),['a/fast','b/long','c/fast'])
})
test('discovery disables sessions, tools and ambient context',()=>{
  const args=buildPiIsolatedRpcArgs({noSession:true,stripExtPath:'strip.mjs'})
  for(const option of ['tools','mcp','extensions','skills','prompt-templates','themes','context-files','approve','session'])
    assert.ok(args.includes('--no-'+option))
  assert.equal(args[args.indexOf('--system-prompt')+1],' ')
})