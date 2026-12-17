import { Rpc } from '@opencode/plugin/rpc';

/** Display-only notices for the TUI: they never enter the session inbox, so they neither pin to the transcript bottom nor reach the agent. */
export const AdvisorRpc = Rpc.define({
  id: 'opencode-advisor',
  methods: {},
  events: {
    notice: {
      schema: {
        type: 'object',
        properties: { sessionID: { type: 'string' }, text: { type: 'string' } },
        required: ['sessionID', 'text'],
        additionalProperties: false,
      },
    },
  },
});
