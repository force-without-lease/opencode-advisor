import { Plugin } from '@opencode/plugin/tui';
import { AdvisorRpc } from './rpc.ts';

export default Plugin.define({
  id: 'opencode-advisor',
  setup(context) {
    return context.client.rpc(AdvisorRpc).events.on('notice', (event) => {
      const { sessionID, text } = event.data as { sessionID: string; text: string };
      context.ui.toast.show({ title: 'Advisor', message: text, sessionID });
    });
  },
});
