import { pathToFileURL } from 'node:url';

// The parent owns this process and its inherited read-only source descriptor.
process.once('disconnect', () => process.exit(1));
process.once('message', async ({ module, input, records, artifacts, profile, duration }) => {
  try {
    const { prepareProfile } = await import(pathToFileURL(module).href);
    const id = await prepareProfile({ input: { ...input, sourceFd: 4 }, records, artifacts, profile, duration });
    process.send(typeof id === 'string' && /^[a-f0-9]{64}$/.test(id) ? id : null, error => {
      process.exit(error ? 1 : 0);
    });
  } catch {
    process.exit(1);
  }
});
