// The integration tests supply their own feeds, temporary accounts and mock gateway.
// Keep developer settings out of the server and its CLI subprocesses.
for (const name of Object.keys(process.env)) {
  if (name.startsWith('NEC_') || name === 'IBKR_GATEWAY') delete process.env[name];
}
