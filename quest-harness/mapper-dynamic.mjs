import { defineDoc, defineExtension, defineTool } from '@earendil-works/pi-durable';

/** Committed with child creation; no credential or browser secret is stored here. */
export const MapperJobDoc = defineDoc({
  kind: 'quest.mapper-job', version: 1, scope: 'conversation', history: 'latest',
  fork: 'initial', checkpointWhen: () => false,
  initial: () => ({ job: null }),
});

function toolsFrom(extensions) {
  const tools = new Map();
  for (const extension of extensions) {
    for (const tool of extension.tools ?? []) {
      if (tools.has(tool.name)) throw new Error(`Duplicate mapper tool ${tool.name}`);
      tools.set(tool.name, tool);
    }
  }
  return tools;
}

/**
 * A stable registered extension delegates execution to per-child tools. Each child
 * reads its own durable job document, so a restart rebuilds the same job bindings
 * without registering ephemeral extension names or sharing evidence directories.
 */
export function createDynamicMapperExtension({ templateExtensions, buildExtensions,
  jobDoc = MapperJobDoc, extensionName = 'quest-mapper-dynamic' }) {
  if (!Array.isArray(templateExtensions) || !templateExtensions.length || typeof buildExtensions !== 'function') {
    throw new Error('Template mapper tools and a child extension factory are required');
  }
  const templates = toolsFrom(templateExtensions);
  const instances = new Map();
  let closePromise;
  async function closeExtensions(extensions) {
    const closers = [...new Set(extensions)].filter((item) => typeof item?.close === 'function');
    const outcomes = await Promise.allSettled(closers.map((item) => item.close()));
    const errors = outcomes.filter((item) => item.status === 'rejected').map((item) => item.reason);
    if (errors.length) throw new AggregateError(errors, 'Dynamic extension cleanup failed');
  }
  async function toolFor(name, api, context) {
    if (closePromise) throw new Error('Mapper extensions are closed');
    const state = await api.snapshot(jobDoc, api.conversationId, context);
    const job = state?.job;
    if (!job?.jobId || !job?.target || !Array.isArray(job.caseIds)) {
      throw new Error('Mapper child has no durable delegated job');
    }
    let pending = instances.get(api.conversationId);
    if (!pending) {
      pending = (async () => {
        const extensions = await buildExtensions(job);
        try {
          const bound = { jobId: job.jobId, extensions, tools: toolsFrom(extensions) };
          for (const templateName of templates.keys()) {
            if (!bound.tools.has(templateName)) throw new Error(`Mapper child is missing ${templateName}`);
          }
          return bound;
        } catch (error) {
          await closeExtensions(extensions).catch(() => {});
          throw error;
        }
      })();
      instances.set(api.conversationId, pending);
    }
    let bound;
    try { bound = await pending; }
    catch (error) { instances.delete(api.conversationId); throw error; }
    if (bound.jobId !== job.jobId) throw new Error('Mapper conversation job changed unexpectedly');
    const tool = bound.tools.get(name);
    if (!tool) throw new Error(`Mapper tool ${name} was not bound`);
    return tool;
  }
  const extension = defineExtension({
    name: extensionName,
    tools: [...templates.values()].map((template) => defineTool({
      ...template,
      execute: async (args, api, context) =>
        (await toolFor(template.name, api, context)).execute(args, api, context),
    })),
  });
  Object.defineProperty(extension, 'close', { value: () => {
    if (!closePromise) closePromise = (async () => {
      const bound = await Promise.allSettled([...instances.values()]);
      instances.clear();
      await closeExtensions([
        ...templateExtensions,
        ...bound.filter((item) => item.status === 'fulfilled')
          .flatMap((item) => item.value.extensions),
      ]);
    })();
    return closePromise;
  } });
  return extension;
}
