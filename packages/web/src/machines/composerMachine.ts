import type { QuoteRef } from '@damiao/contracts'
import { assign, setup } from 'xstate'

export interface ComposerAttachment {
  readonly path: string
  readonly name: string
  readonly file: File
}

export interface ComposerContext {
  readonly draft: string
  readonly quote: QuoteRef | null
  readonly attachments: readonly ComposerAttachment[]
  readonly uploading: number
  readonly uploadError: string | null
  readonly error: string | null
}

export type ComposerEvent =
  | { readonly type: 'CHANGE_DRAFT'; readonly value: string }
  | { readonly type: 'CHANGE_QUOTE'; readonly quote: QuoteRef | null }
  | { readonly type: 'UPLOAD_STARTED'; readonly count: number }
  | { readonly type: 'UPLOAD_SUCCEEDED'; readonly attachment: ComposerAttachment }
  | { readonly type: 'UPLOAD_FAILED'; readonly message: string }
  | { readonly type: 'REMOVE_ATTACHMENT'; readonly attachment: ComposerAttachment }
  | { readonly type: 'SUBMIT'; readonly hasAttachments?: boolean }
  | { readonly type: 'SUBMIT_SUCCEEDED' }
  | { readonly type: 'SUBMIT_FAILED'; readonly message: string }
  | { readonly type: 'RESET' }

const initialContext: ComposerContext = {
  draft: '',
  quote: null,
  attachments: [],
  uploading: 0,
  uploadError: null,
  error: null,
}

export const composerMachine = setup({
  types: {
    context: {} as ComposerContext,
    events: {} as ComposerEvent,
    input: {} as string | undefined,
  },
  guards: {
    hasContent: ({ context, event }) => context.uploading === 0 && (
      context.draft.trim().length > 0
      || context.attachments.length > 0
      || (event.type === 'SUBMIT' && Boolean(event.hasAttachments))
    ),
  },
}).createMachine({
  id: 'composer',
  context: ({ input }) => ({ ...initialContext, draft: input ?? '' }),
  initial: 'idle',
  on: {
    CHANGE_DRAFT: { actions: assign({ draft: ({ event }) => event.value }) },
    CHANGE_QUOTE: { actions: assign({ quote: ({ event }) => event.quote }) },
    UPLOAD_STARTED: {
      actions: assign({ uploading: ({ context, event }) => context.uploading + event.count, uploadError: null }),
    },
    UPLOAD_SUCCEEDED: {
      actions: assign({
        uploading: ({ context }) => Math.max(0, context.uploading - 1),
        attachments: ({ context, event }) => [...context.attachments, event.attachment],
      }),
    },
    UPLOAD_FAILED: {
      actions: assign({
        uploading: ({ context }) => Math.max(0, context.uploading - 1),
        uploadError: ({ event }) => event.message,
      }),
    },
    REMOVE_ATTACHMENT: {
      actions: assign({
        attachments: ({ context, event }) => context.attachments.filter((item) => item !== event.attachment),
      }),
    },
    RESET: { actions: assign(initialContext) },
  },
  states: {
    idle: {
      on: {
        SUBMIT: { guard: 'hasContent', target: 'submitting', actions: assign({ error: null }) },
      },
    },
    submitting: {
      on: {
        CHANGE_DRAFT: {},
        CHANGE_QUOTE: {},
        SUBMIT_SUCCEEDED: { target: 'idle', actions: assign(initialContext) },
        SUBMIT_FAILED: {
          target: 'failed',
          actions: assign({ error: ({ event }) => event.message }),
        },
      },
    },
    failed: {
      on: {
        CHANGE_DRAFT: {
          target: 'idle',
          actions: assign({ draft: ({ event }) => event.value, error: null }),
        },
        SUBMIT: { guard: 'hasContent', target: 'submitting', actions: assign({ error: null }) },
        RESET: { target: 'idle', actions: assign(initialContext) },
      },
    },
  },
})
