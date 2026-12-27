import test from 'node:test'
import assert from 'node:assert/strict'

import { makeExistingSupervisorRuntime, withTempDir } from './helpers/harness.js'

test('starting/reloading an existing supervisor session keeps its owner-selected model', async () => {
  await withTempDir(async dir => {
    const agentId = 'session-existing-supervisor'
    const { runtime, selections } = await makeExistingSupervisorRuntime({ dir, agentId })
    try {
      await runtime.start()
      assert.equal(runtime.sessionId, agentId)
      assert.deepEqual(selections, [], 'reloading must not call agent.model.select on the existing supervisor session')
    } finally {
      await runtime.stop()
    }
  }, 'qq-model-reload-')
})
