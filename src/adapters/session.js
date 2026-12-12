// Session identity is transport metadata, independent of token reporting.
export function trackSession({ resumeSessionId, onSession, stop }) {
  let sessionId = null;
  let error = null;
  const fail = (code, message) => {
    error ||= Object.assign(new Error(message), { code });
    stop?.();
  };
  return {
    get id() { return sessionId; },
    get error() { return error; },
    observe(...ids) {
      for (const id of ids) {
        if (id == null || id === '') continue;
        if (typeof id !== 'string' || id !== (resumeSessionId || sessionId || id)) {
          fail('session_mismatch', 'Native worker session identity changed or did not match the requested session.');
          return;
        }
        if (!sessionId) {
          sessionId = id;
          try { onSession?.({ sessionId: id }); }
          catch (cause) { fail('session_unavailable', `Could not persist native worker session: ${cause.message}`); }
        }
      }
    },
    finish() {
      if (resumeSessionId && !sessionId) fail('session_unavailable', 'The resumed worker did not confirm its native session identity.');
      return error;
    },
  };
}
