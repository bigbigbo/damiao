import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Thread, ThreadId } from '@damiao/contracts'
import { assertProperty, schemaArbitrary } from '@damiao/testing'
import fc from 'fast-check'
import { selectKnownThreads } from '../src/queries/threadProjection.js'
import {
  initialWorkspaceState, selectArchiveThread, selectCanvas,
  selectVisibleConversation, updateWorkspace, type WorkspaceMsg,
} from '../src/tea/workspace.js'

test('workspace keeps search jump versions monotonic and archive completions scoped to the matching thread', () => {
  const thread = schemaArbitrary(Thread)
  const messages: fc.Arbitrary<WorkspaceMsg>[] = [
    fc.constant({ type: 'searchJump' }),
    fc.constant({ type: 'clearToken' }),
    fc.boolean().map((open) => ({ type: 'searchOpen', open })),
    thread.map((value) => ({ type: 'archiveSelected', thread: value })),
    thread.map(({ id }) => ({ type: 'archiveClosed', id })),
  ]
  assertProperty(fc.property(fc.array(fc.oneof(...messages)), (events) => {
    let state = initialWorkspaceState
    let jumps = 0
    for (const msg of events) {
      const previous = state
      state = updateWorkspace(state, msg)
      if (msg.type === 'searchJump') {
        jumps++
        assert.equal(state.searchOpen, false)
      }
      if (msg.type === 'clearToken') {
        assert.equal(state.searchOpen, false)
        assert.equal(state.archiveConfirm, null)
      }
      if (msg.type === 'archiveClosed' && previous.archiveConfirm?.thread.id !== msg.id) {
        assert.equal(state.archiveConfirm, previous.archiveConfirm)
      }
      assert.equal(state.searchJumpVersion, jumps)
    }
  }))
})

test('thread projections retain the newest listing and only mark the live visible lane read', () => {
  assertProperty(fc.property(
    schemaArbitrary(Thread), fc.nat(100), fc.nat(100), fc.boolean(), fc.boolean(), fc.boolean(),
    (fixture, openedVersion, archivedVersion, history, enabled, desktop) => {
      const open = { ...fixture, status: 'open', version: openedVersion } as const
      const archived = { ...fixture, status: 'closed', version: archivedVersion } as const
      const [known] = selectKnownThreads([open], [archived])
      assert.equal(known, archivedVersion > openedVersion ? archived : open)
      const archive = updateWorkspace(initialWorkspaceState, { type: 'archiveSelected', thread: fixture })
      assert.equal(selectArchiveThread(archive, [open]), open)
      const canvas = selectCanvas({ layout: 'focusedThread', threadId: ThreadId.make(fixture.id), ...(history ? { aroundSeq: 1 } : {}) })
      const visible = selectVisibleConversation(canvas, known?.status === 'open', enabled, desktop)
      assert.equal(visible, enabled && !history && openedVersion >= archivedVersion ? `thread:${fixture.id}` : null)
      const split = selectCanvas({ layout: 'mainWithMiniApp', appId: 'fixture' })
      assert.equal(selectVisibleConversation(split, false, enabled, desktop), enabled && desktop ? 'main' : null)
    },
  ))
})
